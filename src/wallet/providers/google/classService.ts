import { inspect } from "node:util";
import { randomUUID } from "node:crypto";

import { assertIssuerScopedId, getAuthenticatedClient, GoogleWalletApiError } from "./client";
import type { LoyaltyClassInput, LoyaltyMerchantLocationInput, LoyaltyMessageInput } from "./types";
import { trimPassMessages } from "./objectService";
import type { GoogleAddMessageResponse, GoogleMessage } from "./objectService";

interface GoogleImage {
  sourceUri: {
    uri: string;
  };
  contentDescription?: {
    defaultValue: {
      language: string;
      value: string;
    };
  };
}

interface GoogleUri {
  uri: string;
  description?: string;
  id?: string;
}

interface GoogleLocalizedString {
  defaultValue: {
    language: string;
    value: string;
  };
}

export interface GoogleAppLinkData {
  webAppLinkInfo: {
    appTarget: {
      targetUri: GoogleUri;
    };
  };
  displayText: GoogleLocalizedString;
}

export interface GoogleLoyaltyClassLinkFields {
  appLinkData?: GoogleAppLinkData;
  linksModuleData?: {
    uris: GoogleUri[];
  };
}

interface GoogleLoyaltyClassRequest {
  id: string;
  issuerName: string;
  reviewStatus: "UNDER_REVIEW";
  programName: string;
  accountNameLabel: string;
  accountIdLabel: string;
  hexBackgroundColor?: string;
  programLogo?: GoogleImage;
  heroImage?: GoogleImage;
  homepageUri?: GoogleUri;
  textModulesData?: Array<{
    id?: string;
    header: string;
    body: string;
  }>;
  linksModuleData?: {
    uris: GoogleUri[];
  };
  appLinkData?: GoogleAppLinkData;
  rewardsTierLabel?: string;
  rewardsTier?: string;
  callbackOptions?: { url: string };
  merchantLocations?: GoogleMerchantLocation[];
  messages?: GoogleMessage[];
  classTemplateInfo: {
    cardTemplateOverride: {
      cardRowTemplateInfos: GoogleCardRowTemplateInfo[];
    };
    detailsTemplateOverride?: {
      detailsItemInfos: Array<{
        item: GoogleTemplateItem;
      }>;
    };
  };
}

export interface GoogleClassBuildOptions {
  /**
   * Test-only: leave detailsTemplateOverride unset so Google's default details layout is used.
   * Production callers never pass this, so default behavior is unchanged.
   */
  omitDetailsTemplateOverride?: boolean;
}

interface GoogleAddMessageRequest {
  message: GoogleMessage;
}

interface GoogleMerchantLocation {
  address?: string;
  latitude: number;
  longitude: number;
}

export interface GoogleLoyaltyClassLocations {
  id: string;
  merchantLocations?: GoogleMerchantLocation[];
}

type GoogleCardRowTemplateInfo =
  | {
      oneItem: {
        item: GoogleTemplateItem;
      };
    }
  | {
      twoItems: {
        startItem: GoogleTemplateItem;
        endItem: GoogleTemplateItem;
      };
    }
  | {
      threeItems: {
        startItem: GoogleTemplateItem;
        middleItem: GoogleTemplateItem;
        endItem: GoogleTemplateItem;
      };
    };

interface GoogleTemplateItem {
  firstValue: {
    fields: Array<{
      fieldPath: string;
    }>;
  };
}

/**
 * The fields a template can take away (no logo, no hero image, no appointment button). The body
 * leaves them out, and a PATCH leaves an omitted field as it was, so a removed hero image or button
 * stayed on every pass. Google clears a field sent as null (Wallet performance tips, "patch").
 */
const CLEARABLE_CLASS_FIELDS = ["programLogo", "heroImage", "appLinkData"] as const;

const withClearedFields = (body: GoogleLoyaltyClassRequest): Record<string, unknown> => ({
  ...body,
  ...Object.fromEntries(
    CLEARABLE_CLASS_FIELDS.filter((field) => body[field] === undefined).map((field) => [
      field,
      null
    ])
  )
});

export const createOrUpdateClass = async (
  input: LoyaltyClassInput,
  options: GoogleClassBuildOptions = {}
): Promise<void> => {
  assertIssuerScopedId(input.classId, "classId");

  const client = getAuthenticatedClient();
  const classPath = `/loyaltyClass/${encodeURIComponent(input.classId)}`;
  const body = toGoogleLoyaltyClassBody(input, options);

  try {
    await client.request<unknown>(classPath);
    console.info("Google Wallet LoyaltyClass exists; PATCHing class", { classId: input.classId });

    const patchResponse = await client.requestWithResponse<unknown>(classPath, {
      method: "PATCH",
      body: withClearedFields(body)
    });

    logFullObject("Google Wallet LoyaltyClass PATCH response", {
      classId: input.classId,
      status: patchResponse.status,
      statusText: patchResponse.statusText,
      responseBody: patchResponse.body
    });

    await logVerifiedClassLinkFields(input.classId, body);
  } catch (error) {
    if (error instanceof GoogleWalletApiError && error.status === 404) {
      await client.request<unknown>("/loyaltyClass", {
        method: "POST",
        body
      });
      await logVerifiedClassLinkFields(input.classId, body);
      return;
    }

    throw error;
  }
};

export const getLoyaltyClassLinkFields = async (
  classId: string
): Promise<GoogleLoyaltyClassLinkFields> => {
  assertIssuerScopedId(classId, "classId");

  const classResponse = await getAuthenticatedClient().request<GoogleLoyaltyClassLinkFields>(
    `/loyaltyClass/${encodeURIComponent(classId)}`
  );

  return {
    appLinkData: classResponse.appLinkData,
    linksModuleData: classResponse.linksModuleData
  };
};

export const getLoyaltyClassLocations = async (
  classId: string
): Promise<GoogleLoyaltyClassLocations> => {
  assertIssuerScopedId(classId, "classId");

  return getAuthenticatedClient().request<GoogleLoyaltyClassLocations>(
    `/loyaltyClass/${encodeURIComponent(classId)}`
  );
};

export const addClassMessage = async (
  classId: string,
  message: Omit<LoyaltyMessageInput, "id"> & { id?: string }
): Promise<string> => {
  assertIssuerScopedId(classId, "classId");

  const messageId = message.id ?? randomUUID();
  const body: GoogleAddMessageRequest = {
    message: toGoogleMessage({ ...message, id: messageId })
  };

  const response = await getAuthenticatedClient().request<GoogleAddMessageResponse>(
    `/loyaltyClass/${encodeURIComponent(classId)}/addMessage`,
    {
      method: "POST",
      body
    }
  );
  await trimPassMessages(`/loyaltyClass/${encodeURIComponent(classId)}`, response);

  return messageId;
};

export const removeClassMessage = async (classId: string, messageId: string): Promise<void> => {
  assertIssuerScopedId(classId, "classId");

  const client = getAuthenticatedClient();
  const existingClass = await client.request<{ messages?: GoogleMessage[] }>(
    `/loyaltyClass/${encodeURIComponent(classId)}`
  );
  const messages = (existingClass.messages ?? []).filter((message) => message.id !== messageId);

  await client.request<unknown>(`/loyaltyClass/${encodeURIComponent(classId)}`, {
    method: "PATCH",
    body: { messages }
  });
};

/** Empties a class's shared message list. Returns how many messages it held (0: nothing written). */
export const clearClassMessages = async (classId: string, apply: boolean): Promise<number> => {
  assertIssuerScopedId(classId, "classId");

  const client = getAuthenticatedClient();
  const path = `/loyaltyClass/${encodeURIComponent(classId)}`;
  const existing = await client.request<{ messages?: GoogleMessage[] }>(path);
  const count = existing.messages?.length ?? 0;

  if (apply && count > 0) {
    await client.request<unknown>(path, { method: "PATCH", body: { messages: [] } });
  }

  return count;
};

export const setClassLocations = async (
  classId: string,
  locations: LoyaltyMerchantLocationInput[]
): Promise<void> => {
  assertIssuerScopedId(classId, "classId");

  if (locations.length > 10) {
    throw new Error("Google Wallet MerchantLocations cannot exceed 10 per class");
  }

  await getAuthenticatedClient().request<unknown>(`/loyaltyClass/${encodeURIComponent(classId)}`, {
    method: "PATCH",
    body: {
      reviewStatus: "UNDER_REVIEW",
      merchantLocations: locations.map((location) => ({
        address: location.name,
        latitude: location.latitude,
        longitude: location.longitude
      }))
    }
  });
};

const toGoogleLoyaltyClassBody = (
  input: LoyaltyClassInput,
  options: GoogleClassBuildOptions = {}
): GoogleLoyaltyClassRequest => ({
  id: input.classId,
  issuerName: input.issuerName,
  reviewStatus: "UNDER_REVIEW",
  programName: input.programName,
  accountNameLabel: input.accountNameLabel ?? "Nombre de miembro",
  accountIdLabel: input.accountIdLabel ?? "N.º de miembro",
  hexBackgroundColor: input.hexBackgroundColor,
  ...(input.logoUrl ? { programLogo: toGoogleImage(input.logoUrl) } : {}),
  ...(input.heroImageUrl
    ? { heroImage: toGoogleImage(input.heroImageUrl, input.heroImageDescription) }
    : {}),
  homepageUri: {
    uri: input.homepageUrl
  },
  textModulesData: withDefaultCardTextModules(input.textModules, input.issuerName).map(
    (module) => ({
      id: module.id,
      header: module.header,
      body: module.body
    })
  ),
  linksModuleData: input.linkModules
    ? {
        uris: input.linkModules.map((linkModule) => ({
          id: linkModule.tag,
          description: linkModule.description ?? linkModule.tag,
          uri: linkModule.url
        }))
      }
    : undefined,
  appLinkData: input.appLink
    ? {
        webAppLinkInfo: {
          appTarget: {
            targetUri: {
              uri: input.appLink.url,
              description: input.appLink.description ?? input.appLink.displayText
            }
          }
        },
        displayText: {
          defaultValue: {
            language: "en-US",
            value: input.appLink.displayText
          }
        }
      }
    : undefined,
  rewardsTierLabel: input.rewardsTierLabel,
  rewardsTier: input.rewardsTier,
  ...(input.callbackUrl ? { callbackOptions: { url: input.callbackUrl } } : {}),
  classTemplateInfo: buildClassTemplateInfo(
    options,
    (input.linkModules ?? []).map((linkModule) => linkModule.tag)
  )
});

const withDefaultCardTextModules = (
  modules: LoyaltyClassInput["textModules"] = [],
  clinicName: string
): NonNullable<LoyaltyClassInput["textModules"]> => {
  const hasModule = (id: string): boolean => modules.some((module) => module.id === id);

  return [
    ...(!hasModule("clinic") ? [{ id: "clinic", header: "Centro", body: clinicName }] : []),
    ...(!hasModule("benefit_cta")
      ? [{ id: "benefit_cta", header: "Beneficio", body: "Ver beneficios" }]
      : []),
    ...modules
  ];
};

const toGoogleImage = (uri: string, description?: string): GoogleImage => ({
  sourceUri: {
    uri
  },
  ...(description
    ? {
        contentDescription: {
          defaultValue: {
            language: "es",
            value: description
          }
        }
      }
    : {})
});

const toGoogleMessage = (message: LoyaltyMessageInput): GoogleMessage => ({
  id: message.id,
  header: message.header,
  body: message.body,
  messageType: message.notify ? "TEXT_AND_NOTIFY" : "TEXT"
});

/**
 * The ids of the class links that have a fixed place in the details view. Every other link is one
 * of the clinic's own buttons (plus "web"), and they share the "buttons" place, in the order given.
 */
export const CATALOGUE_LINK_ID = "catalogue";
export const CONTACT_LINK_IDS = ["call", "message"] as const;

/**
 * Production detailsTemplateOverride field paths, in display order: the order the Voone team asked
 * for ("Order and copy", point 1). Google lists a link as an item like any other, so the clinic's
 * buttons sit in the middle and call / write sit after the messages.
 *
 * Absent items are skipped by Google: a per-member module that is not on the object (a pending x2,
 * a member with no referral link, no history), a link the class does not carry (a clinic with no
 * phone, no live programme) or a message nobody sent simply do not render.
 *
 * No "Centro" row (the programme's name is on the card already) and no "Nombre de miembro" row (the
 * name is on the front); the member number is under the QR on the front, once.
 *
 * Shared with scripts so one-off class patches stay in sync with the builder.
 */
export const detailsFieldPaths = (linkIds: readonly string[] = []): string[] => {
  const has = (id: string): boolean => linkIds.includes(id);
  const fixed: readonly string[] = [CATALOGUE_LINK_ID, ...CONTACT_LINK_IDS];

  return [
    // 1. Information.
    "class.textModulesData['info']",
    // 2. The tier's benefits (per member for a clinic whose programme owns them, otherwise the
    // clinic's own text), then the rewards catalogue, the clinic's public club page.
    "object.textModulesData['tierbenefits']",
    "class.textModulesData['benefits']",
    ...(has(CATALOGUE_LINK_ID) ? [linkFieldPath(CATALOGUE_LINK_ID)] : []),
    // 3. The rewards waiting, then a pending x2.
    "object.textModulesData['rewards']",
    "object.textModulesData['boost']",
    // 4. The clinic's buttons (the main "book" button is the class's app link, which Google draws
    // itself).
    ...linkIds.filter((id) => !fixed.includes(id)).map(linkFieldPath),
    // 5. The code and sign-up link to recommend the clinic, then the link itself, tappable: a URL
    // inside the text module is not.
    "object.textModulesData['referral']",
    "object.linksModuleData.uris['referral']",
    // 6. The latest movements, newest first.
    "object.textModulesData['history']",
    // 7. Messages.
    ...MESSAGE_DETAILS_FIELD_PATHS,
    // 8 and 9. Call the centre, write to the centre.
    ...CONTACT_LINK_IDS.filter(has).map(linkFieldPath),
    // 10. Member since.
    "object.textModulesData['member_since']"
  ];
};

/**
 * Messages items appended to the production details template so TEXT_AND_NOTIFY messages
 * render on the pass details view (confirmed on test class tpl_test_default).
 */
export const MESSAGE_DETAILS_FIELD_PATHS = ["class.messages", "object.messages"] as const;

/**
 * Builds classTemplateInfo exactly as the production class body does.
 * Shared with scripts so one-off class patches stay in sync with the builder.
 */
/**
 * The details-view item of one link. With a detailsTemplateOverride, Google renders only the
 * fields listed in it, so a link left out of the template never appears on the pass even though
 * it sits in linksModuleData.
 */
export const linkFieldPath = (linkId: string): string => `class.linksModuleData.uris['${linkId}']`;

export const buildClassTemplateInfo = (
  options: GoogleClassBuildOptions = {},
  /** The ids of the class's linksModuleData uris, in display order. */
  linkIds: readonly string[] = []
): GoogleLoyaltyClassRequest["classTemplateInfo"] => ({
  cardTemplateOverride: {
    cardRowTemplateInfos: [
      {
        twoItems: {
          startItem: toTemplateItem("object.accountName"),
          endItem: toTemplateItem("object.textModulesData['points']")
        }
      },
      // The member number is not a cell here: it is the label under the QR, as on Apple. Under the
      // name come the tier and what the programme has saved the member, then the reward. The
      // savings are absent from the object of a member who has saved nothing, where its cell simply
      // stays empty.
      {
        twoItems: {
          startItem: toTemplateItem("object.textModulesData['tier']"),
          endItem: toTemplateItem("object.textModulesData['savings']")
        }
      },
      // Last: the next reward and the distance to it (Google shows the first non-empty field, so a
      // member with none, no programme or nothing left to earn, sees "Ver beneficios" instead),
      // and how many rewards are waiting, the stamp-card count. Absent from objects that do not
      // carry it (a clinic with no programme), where its cell stays empty.
      {
        twoItems: {
          startItem: toTemplateItem(
            "object.textModulesData['next_reward']",
            "class.textModulesData['benefit_cta']"
          ),
          endItem: toTemplateItem("object.textModulesData['rewards_count']")
        }
      }
    ]
  },
  ...(options.omitDetailsTemplateOverride
    ? {}
    : {
        detailsTemplateOverride: {
          detailsItemInfos: [
            ...detailsFieldPaths(linkIds).map((fieldPath) => ({
              item: toTemplateItem(fieldPath)
            }))
          ]
        }
      })
});

/** One cell. Given several paths, Google shows the first that is not empty on the pass. */
export const toTemplateItem = (...fieldPaths: string[]): GoogleTemplateItem => ({
  firstValue: {
    fields: fieldPaths.map((fieldPath) => ({ fieldPath }))
  }
});

const logVerifiedClassLinkFields = async (
  classId: string,
  expectedBody: GoogleLoyaltyClassRequest
): Promise<void> => {
  const classPath = `/loyaltyClass/${encodeURIComponent(classId)}`;
  const getResponse =
    await getAuthenticatedClient().requestWithResponse<GoogleLoyaltyClassLinkFields>(classPath);
  const actualFields: GoogleLoyaltyClassLinkFields = {
    appLinkData: getResponse.body.appLinkData,
    linksModuleData: getResponse.body.linksModuleData
  };

  logFullObject("Google Wallet LoyaltyClass GET link-field verification", {
    classId,
    status: getResponse.status,
    statusText: getResponse.statusText,
    appLinkData: actualFields.appLinkData,
    linksModuleData: actualFields.linksModuleData
  });

  const mismatches = getClassLinkFieldMismatches(expectedBody, actualFields);

  if (mismatches.length > 0) {
    logFullObject(
      "Google Wallet LoyaltyClass link fields were not persisted as sent",
      {
        classId,
        mismatches,
        expected: {
          appLinkData: expectedBody.appLinkData,
          linksModuleData: expectedBody.linksModuleData
        },
        actual: actualFields
      },
      "warn"
    );
  }
};

const logFullObject = (message: string, value: unknown, level: "info" | "warn" = "info"): void => {
  console[level](message, inspect(value, { colors: false, depth: null, maxArrayLength: null }));
};

const getClassLinkFieldMismatches = (
  expectedBody: GoogleLoyaltyClassRequest,
  actualFields: GoogleLoyaltyClassLinkFields
): string[] => {
  const mismatches: string[] = [];
  const expectedAppLink = expectedBody.appLinkData;
  const actualAppLink = actualFields.appLinkData;

  if (
    expectedAppLink?.displayText.defaultValue.value !==
    actualAppLink?.displayText?.defaultValue?.value
  ) {
    mismatches.push("appLinkData.displayText.defaultValue.value");
  }

  if (
    expectedAppLink?.displayText.defaultValue.language !==
    actualAppLink?.displayText?.defaultValue?.language
  ) {
    mismatches.push("appLinkData.displayText.defaultValue.language");
  }

  if (
    expectedAppLink?.webAppLinkInfo.appTarget.targetUri.uri !==
    actualAppLink?.webAppLinkInfo?.appTarget?.targetUri?.uri
  ) {
    mismatches.push("appLinkData.webAppLinkInfo.appTarget.targetUri.uri");
  }

  if (
    expectedAppLink?.webAppLinkInfo.appTarget.targetUri.description !==
    actualAppLink?.webAppLinkInfo?.appTarget?.targetUri?.description
  ) {
    mismatches.push("appLinkData.webAppLinkInfo.appTarget.targetUri.description");
  }

  const expectedUris = expectedBody.linksModuleData?.uris ?? [];
  const actualUris = actualFields.linksModuleData?.uris ?? [];

  if (expectedUris.length !== actualUris.length) {
    mismatches.push("linksModuleData.uris.length");
  }

  expectedUris.forEach((expectedUri, index) => {
    const actualUri = actualUris[index];

    if (expectedUri.uri !== actualUri?.uri) {
      mismatches.push(`linksModuleData.uris[${index}].uri`);
    }

    if (expectedUri.description !== actualUri?.description) {
      mismatches.push(`linksModuleData.uris[${index}].description`);
    }
  });

  return mismatches;
};
