import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { Prisma } from "@prisma/client";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import { NOT_TEST_ONLY_NOTIFICATION } from "../../src/modules/members/test-member";
import { RAN_NOTIFICATION } from "../../src/modules/notifications/automations/dispatch.service";
import { GUARD_ALLOWLIST } from "./guard-allowlist";

/**
 * No figure may count a test member (Member.isTest), and a new query must not forget that.
 *
 * This reads every .ts under src and scripts and finds each query that counts or sums member data:
 * count, aggregate and groupBy, a relation `_count`, `findMany(...).length` and raw SQL. Each one
 * must carry the test-member filter in its own `where`, or be listed in guard-allowlist.ts with a
 * reason. When it fails, filter the query with a helper from src/modules/members/test-member.ts.
 *
 * It reads syntax, not types. A `where` built from a constant or a one-expression function of the
 * same file is followed to its definition; one built from a parameter is not, so it is reported.
 * It does not see rows loaded first and counted later (`const rows = await findMany(...)`, then
 * `rows.length`), nor a filter applied in code after the query.
 */

const MODELS = [
  "member",
  "paidVisit",
  "pointsTransaction",
  "memberReward",
  "memberSaving",
  "memberBono",
  "referral",
  "reviewFeedback",
  "notification",
  "notificationDelivery",
  "walletObject",
  "passClaim",
  "memberWalletMessage"
];

/**
 * Shared filters another file may import, with the `where` keys each one filters by: a later key
 * of the same name replaces it. "keeps the filter" below checks both against each definition.
 */
const FILTERS = new Map<string, readonly string[]>([
  ["REAL_MEMBER", ["isTest"]],
  ["REAL_VISIT_MEMBER", ["member"]],
  ["REFERRAL_BOTH_REAL", ["referrer", "referred"]],
  ["referralOfKind", ["referrer", "referred"]],
  ["NOT_TEST_ONLY_NOTIFICATION", ["NOT"]],
  ["RAN_NOTIFICATION", ["OR"]],
  ["cardHolders", ["isTest"]]
]);

/** Filters by the kind it is given; the literal "all" is no filter. */
const KIND_FILTER = "memberKindWhere";

const AGGREGATES = ["count", "aggregate", "groupBy"];
const RAW_QUERIES = ["$queryRaw", "$queryRawUnsafe"];

const delegateOf = (model: string) => model.charAt(0).toLowerCase() + model.slice(1);

/** Every list relation that holds member data, whatever model it hangs from: `members`, `issued`. */
const MEMBER_RELATIONS = new Set(
  Prisma.dmmf.datamodel.models.flatMap((model) =>
    model.fields
      .filter((field) => field.isList && MODELS.includes(delegateOf(field.type)))
      .map((field) => field.name)
  )
);

interface Hit {
  file: string;
  line: number;
  snippet: string;
  filtered: boolean;
}

const unwrap = (node: ts.Expression): ts.Expression =>
  ts.isParenthesizedExpression(node) ||
  ts.isAsExpression(node) ||
  ts.isSatisfiesExpression(node) ||
  ts.isNonNullExpression(node) ||
  ts.isAwaitExpression(node)
    ? unwrap(node.expression)
    : node;

const nameOf = (property: ts.ObjectLiteralElementLike): string | undefined =>
  property.name && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))
    ? property.name.text
    : undefined;

const bindsName = (binding: ts.BindingName, name: string): boolean =>
  ts.isIdentifier(binding)
    ? binding.text === name
    : binding.elements.some(
        (element) => ts.isBindingElement(element) && bindsName(element.name, name)
      );

/**
 * What a name stands for where it is used: the initializer of the nearest constant, "unknown" when
 * it is bound to something this cannot read (a parameter, a `let`), undefined when this file does
 * not declare it (an import).
 */
const definitionOf = (use: ts.Identifier): ts.Expression | "unknown" | undefined => {
  for (let scope: ts.Node = use.parent; scope; scope = scope.parent) {
    if (
      ts.isFunctionLike(scope) &&
      scope.parameters.some((parameter) => bindsName(parameter.name, use.text))
    ) {
      return "unknown";
    }

    if (!ts.isBlock(scope) && !ts.isSourceFile(scope)) continue;

    for (const statement of scope.statements) {
      if (!ts.isVariableStatement(statement)) continue;

      for (const declaration of statement.declarationList.declarations) {
        if (!bindsName(declaration.name, use.text)) continue;

        const constant =
          ts.isIdentifier(declaration.name) &&
          (statement.declarationList.flags & ts.NodeFlags.Const) !== 0;

        return constant && declaration.initializer ? declaration.initializer : "unknown";
      }
    }
  }

  return undefined;
};

/** An object literal, following a constant to where it is written. */
const objectOf = (node: ts.Expression | undefined): ts.ObjectLiteralExpression | undefined => {
  if (!node) return undefined;

  const value = unwrap(node);

  if (ts.isObjectLiteralExpression(value)) return value;
  if (!ts.isIdentifier(value)) return undefined;

  const definition = definitionOf(value);

  return definition === "unknown" ? undefined : objectOf(definition);
};

const valueOf = (
  object: ts.ObjectLiteralExpression | undefined,
  name: string
): ts.Expression | undefined => {
  const property = object?.properties.find((candidate) => nameOf(candidate) === name);

  if (property && ts.isPropertyAssignment(property)) return property.initializer;
  if (property && ts.isShorthandPropertyAssignment(property)) return property.name;

  return undefined;
};

/** Each key of a `where`, and whether what it holds in the end is a test-member filter. */
type Keys = Map<string, boolean>;

const importedKeys = (name: string): Keys | undefined => {
  const keys = FILTERS.get(name);

  return keys && new Map(keys.map((key) => [key, true]));
};

const functionKeys = (fn: ts.Expression): Keys | undefined =>
  ts.isArrowFunction(fn) && !ts.isBlock(fn.body) ? keysOf(fn.body) : undefined;

/** Whether one key's value filters; `isTest` itself does, unless it is left undefined. */
const keyFilters = (name: string, value: ts.Expression): boolean => {
  const inner = unwrap(value);

  if (name === "isTest") return !(ts.isIdentifier(inner) && inner.text === "undefined");
  if (!ts.isArrayLiteralExpression(inner)) return filters(inner);

  return name === "OR"
    ? inner.elements.length > 0 && inner.elements.every((element) => filters(element))
    : name === "AND" && inner.elements.some((element) => filters(element));
};

/** The keys of a `where` in the order they are written, or undefined when it cannot be read. */
const keysOf = (node: ts.Expression): Keys | undefined => {
  const value = unwrap(node);

  if (ts.isIdentifier(value)) {
    const definition = definitionOf(value);

    if (definition === "unknown") return undefined;

    return definition ? keysOf(definition) : importedKeys(value.text);
  }

  if (ts.isCallExpression(value)) {
    if (!ts.isIdentifier(value.expression)) return undefined;

    const definition = definitionOf(value.expression);

    if (definition === "unknown") return undefined;
    if (definition) return functionKeys(definition);
    if (value.expression.text !== KIND_FILTER) return importedKeys(value.expression.text);

    const kind = value.arguments[0];

    return new Map([
      ["isTest", Boolean(kind) && !(ts.isStringLiteral(kind) && kind.text === "all")]
    ]);
  }

  if (ts.isConditionalExpression(value)) {
    const whenTrue = keysOf(value.whenTrue);
    const whenFalse = keysOf(value.whenFalse);

    return whenTrue && whenFalse && eitherOf(whenTrue, whenFalse);
  }

  if (!ts.isObjectLiteralExpression(value)) return undefined;

  let keys: Keys = new Map();

  for (const property of value.properties) {
    if (ts.isSpreadAssignment(property)) {
      keys = spreadOnto(keys, unwrap(property.expression));
      continue;
    }

    const name = nameOf(property);

    if (!name) continue;

    keys.set(
      name,
      ts.isPropertyAssignment(property)
        ? keyFilters(name, property.initializer)
        : ts.isShorthandPropertyAssignment(property) && keyFilters(name, property.name)
    );
  }

  return keys;
};

/** One of two sets of keys: a key filters only if it does in both. */
const eitherOf = (one: Keys, other: Keys): Keys =>
  new Map(
    [...one.keys(), ...other.keys()].map((key) => [
      key,
      (one.get(key) ?? false) && (other.get(key) ?? false)
    ])
  );

/** A later spread replaces the keys it holds. One that cannot be read may replace any of them. */
const spreadOnto = (keys: Keys, spread: ts.Expression): Keys => {
  if (ts.isConditionalExpression(spread)) {
    return eitherOf(
      spreadOnto(keys, unwrap(spread.whenTrue)),
      spreadOnto(keys, unwrap(spread.whenFalse))
    );
  }

  const added = keysOf(spread);

  return added ? new Map([...keys, ...added]) : new Map();
};

/** Whether a `where` always leaves test members out, or asks for one kind of member. */
const filters = (node: ts.Expression | undefined): boolean => {
  const keys = node && keysOf(node);

  if (!keys) return false;

  // A referral has two members, and both sides must be of the kind asked for.
  if (keys.get("referrer") && keys.get("referred")) return true;

  return [...keys].some(([key, kept]) => kept && key !== "referrer" && key !== "referred");
};

/** `<anything>.<model>.<method>(...)`, or `<model>.<method>(...)` on a destructured delegate. */
const modelCall = (node: ts.Node): { method: string; where?: ts.Expression } | undefined => {
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) {
    return undefined;
  }

  const target = unwrap(node.expression.expression);
  const model = ts.isPropertyAccessExpression(target)
    ? target.name.text
    : ts.isIdentifier(target)
      ? target.text
      : "";

  return MODELS.includes(model)
    ? { method: node.expression.name.text, where: valueOf(objectOf(node.arguments[0]), "where") }
    : undefined;
};

const insideAggregate = (node: ts.Node): boolean => {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (ts.isCallExpression(parent) && ts.isPropertyAccessExpression(parent.expression)) {
      return AGGREGATES.includes(parent.expression.name.text);
    }
  }

  return false;
};

/** A relation count: undefined when it counts no member data. */
const relationCount = (property: ts.PropertyAssignment): boolean | undefined => {
  // groupBy's own `_count` (and `having`, `orderBy`) counts the rows its `where` already chose.
  if (insideAggregate(property)) return undefined;

  const value = unwrap(property.initializer);
  const selected = objectOf(valueOf(objectOf(value), "select"));

  if (selected) {
    const counted = selected.properties.filter((relation) =>
      MEMBER_RELATIONS.has(nameOf(relation) ?? "")
    );

    if (counted.length === 0) return undefined;

    return counted.every((relation) =>
      filters(valueOf(objectOf(valueOf(selected, nameOf(relation) ?? "")), "where"))
    );
  }

  // orderBy: { catalogItems: { _count: "desc" } } ranks by a relation that is not member data.
  const owner = property.parent.parent;

  if (ts.isStringLiteral(value) && ts.isPropertyAssignment(owner)) {
    return MEMBER_RELATIONS.has(nameOf(owner) ?? "") ? false : undefined;
  }

  return false;
};

/** SQL that names the flag, and names it for every "Member" it joins under an alias. */
const filtersSql = (sql: string): boolean => {
  const aliases = [...sql.matchAll(/"Member"\s+(?:AS\s+)?(\w+)/gi)]
    .map((match) => match[1])
    .filter((alias) => !/^(where|on|join|left|group|order|for)$/i.test(alias));

  return (
    /"isTest"\s*=/.test(sql) &&
    aliases.every((alias) => new RegExp(`\\b${alias}\\."isTest"\\s*=`).test(sql))
  );
};

const scan = (file: string, text: string): Hit[] => {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const hits: Hit[] = [];
  const add = (node: ts.Node, filtered: boolean) =>
    hits.push({
      file,
      line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
      snippet: node
        .getText(source)
        .replace(/\s+/g, " ")
        .replace(/ \.(?=\w)/g, "."),
      filtered
    });

  const visit = (node: ts.Node): void => {
    const call = modelCall(node);

    if (call && AGGREGATES.includes(call.method)) add(node, filters(call.where));

    if (ts.isPropertyAccessExpression(node) && node.name.text === "length") {
      const list = unwrap(node.expression);
      const listed = modelCall(list);

      if (listed?.method === "findMany") add(list, filters(listed.where));
    }

    // Raw SQL is a tagged template or a call; every one is checked, whatever tables it names.
    const raw = ts.isTaggedTemplateExpression(node)
      ? node.tag
      : ts.isCallExpression(node)
        ? node.expression
        : undefined;

    if (raw && ts.isPropertyAccessExpression(raw) && RAW_QUERIES.includes(raw.name.text)) {
      add(node, filtersSql(node.getText(source).replace(/--.*$/gm, "")));
    }

    if (ts.isPropertyAssignment(node) && nameOf(node) === "_count") {
      const filtered = relationCount(node);

      if (filtered !== undefined) add(node, filtered);
    }

    ts.forEachChild(node, visit);
  };

  visit(source);

  return hits;
};

const root = process.cwd();
const files = ["src", "scripts"].flatMap((folder) =>
  readdirSync(join(root, folder), { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".ts"))
    .map((name) => `${folder}/${name.replaceAll("\\", "/")}`)
    .sort()
);
const sources = new Map(files.map((file) => [file, readFileSync(join(root, file), "utf8")]));
const hits = [...sources].flatMap(([file, text]) => scan(file, text));
const unfiltered = hits.filter((hit) => !hit.filtered);
const covers = (entry: { file: string; snippetStartsWith: string }, hit: Hit) =>
  hit.file === entry.file && hit.snippet.startsWith(entry.snippetStartsWith);

describe("test members: no figure counts them", () => {
  it("filters or explains every query that counts member data", () => {
    const forgotten = unfiltered
      .filter((hit) => !GUARD_ALLOWLIST.some((entry) => covers(entry, hit)))
      .map((hit) => `${hit.file}:${hit.line} ${hit.snippet.slice(0, 140)}`);

    expect(forgotten, "add a filter from src/modules/members/test-member.ts").toEqual([]);
  });

  it("has no stale, vague or unexplained exception", () => {
    const wrong = GUARD_ALLOWLIST.filter(
      (entry) =>
        entry.reason.trim().length < 20 ||
        unfiltered.filter((hit) => covers(entry, hit)).length !== 1
    );

    expect(wrong, "each exception matches exactly one unfiltered query").toEqual([]);
  });

  it("really reads the code: it finds the clinic overview's figures", () => {
    const overview = hits.filter(
      (hit) => hit.file === "src/modules/dashboard/dashboard.service.ts" && hit.filtered
    );

    expect(overview.length).toBeGreaterThan(5);
  });

  it("knows every table that belongs to a member", () => {
    const owned = Prisma.dmmf.datamodel.models
      .filter((model) => model.fields.some((field) => field.type === "Member" && !field.isList))
      .map((model) => delegateOf(model.name));

    expect(owned.filter((model) => !MODELS.includes(model))).toEqual([]);
  });

  // Besides every counted notification it admits the daily runs, which leave a row whoever is due.
  it("RAN_NOTIFICATION keeps the filter in its definition", () => {
    expect(RAN_NOTIFICATION).toEqual({
      OR: [NOT_TEST_ONLY_NOTIFICATION, { segmentJson: { path: ["scheduled"], equals: true } }]
    });
  });

  it.each([...FILTERS].filter(([name]) => name !== "RAN_NOTIFICATION"))(
    "%s keeps the filter in its definition",
    (name, filteredKeys) => {
      const definitions = [...sources].flatMap(([file, text]) => {
        const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);

        return source.statements
          .filter((statement) => ts.isVariableStatement(statement))
          .flatMap((statement) => [...statement.declarationList.declarations])
          .filter((declaration) => bindsName(declaration.name, name));
      });

      expect(definitions).toHaveLength(1);

      const value = definitions[0].initializer;

      const keys = value && (ts.isArrowFunction(value) ? functionKeys(value) : keysOf(value));

      expect([...(keys ?? [])].filter(([, kept]) => kept).map(([key]) => key)).toEqual(
        filteredKeys
      );
    }
  );
});

describe("test members: what the guard accepts", () => {
  const verdicts = (code: string) => scan("example.ts", code).map((hit) => hit.filtered);

  it.each([
    ["no where", "db.member.count()"],
    ["an unfiltered where", "db.member.count({ where: { clinicId } })"],
    [
      "a filter replaced by a later key",
      "db.paidVisit.count({ where: { ...REAL_VISIT_MEMBER, member: { erasedAt: null } } })"
    ],
    [
      "a filter replaced by a later spread",
      "const m = { member: { erasedAt: null } }; db.paidVisit.count({ where: { ...REAL_VISIT_MEMBER, ...m } })"
    ],
    [
      "a filter a later spread may replace",
      "db.paidVisit.count({ where: { ...REAL_VISIT_MEMBER, ...(x ? { member: { id } } : {}) } })"
    ],
    [
      "a filter before a spread it cannot read",
      "const f = (more: W) => db.paidVisit.count({ where: { ...REAL_VISIT_MEMBER, ...more } })"
    ],
    [
      "one side of a referral replaced",
      "db.referral.count({ where: { ...REFERRAL_BOTH_REAL, referred: { erasedAt: null } } })"
    ],
    [
      "a notification filter replaced",
      "db.notification.count({ where: { ...NOT_TEST_ONLY_NOTIFICATION, NOT: { type } } })"
    ],
    ["the flag left undefined", "db.member.count({ where: { isTest: undefined } })"],
    [
      "the flag overwritten with undefined",
      "db.member.count({ where: { ...REAL_MEMBER, isTest: undefined } })"
    ],
    [
      "a call split over lines",
      "db.paidVisit\n  .groupBy({ by: ['memberId'], where: { clinicId } })"
    ],
    [
      "isTest only selected",
      "db.member.aggregate({ where: { clinicId }, select: { isTest: true } })"
    ],
    ["isTest only in a comment", "db.member.count({ where: { clinicId /* isTest: false */ } })"],
    ["a filter on one branch", "db.member.count({ where: { ...(x ? REAL_MEMBER : {}) } })"],
    ["a filter on one side of an OR", "db.member.count({ where: { OR: [REAL_MEMBER, { id }] } })"],
    ["one side of a referral", "db.referral.count({ where: { referrer: { isTest: false } } })"],
    ["every kind", 'db.member.count({ where: memberKindWhere("all") })'],
    [
      "a constant without the filter",
      "const m = { erasedAt: null }; db.member.count({ where: m })"
    ],
    ["a parameter", "const f = (where: W) => db.member.count({ where: { ...where } })"],
    ["a shadowed helper", "const REAL_MEMBER = {}; db.member.count({ where: REAL_MEMBER })"],
    ["a list's length", "(await db.member.findMany({ where: { clinicId } })).length"],
    [
      "a relation count",
      "db.clinic.findMany({ select: { _count: { select: { members: true } } } })"
    ],
    [
      "a relation count whose parent is filtered",
      "db.member.findMany({ where: REAL_MEMBER, select: { _count: { select: { referralsMade: true } } } })"
    ],
    ["every relation counted", "db.clinic.findMany({ include: { _count: true } })"],
    [
      "an order by member count",
      'db.clinic.findMany({ orderBy: { members: { _count: "desc" } } })'
    ],
    ["raw SQL", 'tx.$queryRaw<Row[]>`SELECT COUNT(*) FROM "Member"`'],
    [
      "raw SQL that filters one of two joins",
      'tx.$queryRaw`SELECT 1 FROM "Member" a JOIN "Member" b ON true WHERE a."isTest" = false`'
    ],
    ["raw SQL as a call", "tx.$queryRawUnsafe(sql)"]
  ])("reports %s", (_, code) => {
    expect(verdicts(code)).toEqual([false]);
  });

  it.each([
    ["the flag itself", "db.member.count({ where: { clinicId, isTest: false } })"],
    ["a shared filter", "db.paidVisit.aggregate({ where: { clinicId, ...REAL_VISIT_MEMBER } })"],
    [
      "a later key that carries the filter itself",
      "db.paidVisit.count({ where: { ...REAL_VISIT_MEMBER, member: { erasedAt: null, ...REAL_MEMBER } } })"
    ],
    [
      "a later key that replaces nothing",
      "db.paidVisit.count({ where: { ...REAL_VISIT_MEMBER, voidedAt: null, clinic: { id } } })"
    ],
    [
      "a filter that comes after what it replaces",
      "db.paidVisit.count({ where: { member: { erasedAt: null }, ...REAL_VISIT_MEMBER } })"
    ],
    ["a filter on the member relation", "db.paidVisit.count({ where: { member: REAL_MEMBER } })"],
    [
      "a filtered constant",
      "const m = { a, ...REAL_MEMBER }; db.member.count({ where: { ...m } })"
    ],
    [
      "a function of the same file",
      "const m = (a: A) => ({ a, ...REAL_MEMBER }); db.member.count({ where: m(a) })"
    ],
    ["one kind", "db.member.groupBy({ by, where: memberKindWhere(kind), _count: { _all: true } })"],
    ["a list's length", "(await db.member.findMany({ where: REAL_MEMBER })).length"],
    [
      "a relation count",
      "db.clinic.findMany({ select: { _count: { select: { members: { where: REAL_MEMBER } } } } })"
    ],
    ["raw SQL", 'tx.$queryRaw`SELECT 1 FROM "Member" m WHERE m."isTest" = false`']
  ])("accepts %s", (_, code) => {
    expect(verdicts(code)).toEqual([true]);
  });

  it("leaves other data alone", () => {
    expect(
      verdicts(`
        db.clinic.count({ where: { isActive: true } });
        directory.count({ clinicId });
        db.changeRequest.findMany({ select: { _count: { select: { messages: true } } } });
        db.member.findMany({ where: { clinicId } });
      `)
    ).toEqual([]);
  });
});
