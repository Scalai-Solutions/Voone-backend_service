import { refreshClinicCards } from "../wallet-refresh/clinic-card-refresh";
import { getRefreshStatus } from "../wallet-refresh/refresh-status";
import type { Request, Response } from "express";
import { ZodError } from "zod";

import { isAppError } from "../../common/errors/app-error";
import { ConflictError } from "../../common/errors/conflict-error";
import { TemplateNotFoundError } from "../../common/errors/template.errors";
import {
  clinicContextSchema,
  createVooneTemplateSchema,
  createTemplateSchema,
  templateParamsSchema,
  updateTemplateSchema,
  updateVooneTemplateSchema
} from "./templates.schema";
import { templatesService } from "./templates.service";
import {
  assertClinicIdInScope,
  prismaScopeLookup,
  scopeOptions
} from "../../common/middleware/sandbox-scope";
import { config } from "../../config/env";
import { prisma } from "../../infrastructure/database/prisma-client";

/** Neither x-clinic-id nor ?clinicId= was sent: a caller mistake worth naming precisely. */
class MissingClinicIdError extends Error {}

const getClinicId = (request: Request): string => {
  const headerClinicId = request.header("x-clinic-id");
  const queryClinicId = request.query.clinicId;
  const clinicId =
    headerClinicId ?? (typeof queryClinicId === "string" ? queryClinicId : undefined);

  if (clinicId === undefined || clinicId.trim() === "") {
    throw new MissingClinicIdError();
  }

  return clinicContextSchema.parse({ clinicId }).clinicId;
};

/**
 * The clinic a template call names, checked against the caller's session (sandbox-scope.ts):
 * `x-clinic-id` / `?clinicId=` say which clinic, `x-voone-clinic-id` / `x-voone-sandbox` say
 * which session is asking. A sandbox clinic's templates exist only for its own sandbox session;
 * to anyone else they are "Template not found", like a clinic with no template (guard 4).
 */
const getScopedClinicId = async (request: Request): Promise<string> => {
  const clinicId = getClinicId(request);

  await assertClinicIdInScope(
    request,
    clinicId,
    prismaScopeLookup(prisma),
    scopeOptions({}, config.STAFF_API_KEY),
    () => new TemplateNotFoundError(clinicId)
  );

  return clinicId;
};

/**
 * The signed-in user's email, sent by the dashboard on staff writes so a card-design change
 * can be traced to a person. Optional: absent or blank is recorded as nobody.
 */
const getActor = (request: Request): string | undefined => {
  const actor = request.header("x-actor")?.trim();

  return actor ? actor.slice(0, 254) : undefined;
};

const handleControllerError = (error: unknown, res: Response) => {
  if (error instanceof MissingClinicIdError) {
    res.status(400).json({ message: "Falta el identificador del centro (x-clinic-id)." });
    return;
  }

  if (error instanceof ZodError) {
    res.status(400).json({ message: "Invalid template payload", issues: error.issues });
    return;
  }

  if (error instanceof TemplateNotFoundError) {
    res.status(404).json({ message: "Template not found" });
    return;
  }

  if (error instanceof ConflictError) {
    res.status(409).json({ message: error.message });
    return;
  }

  // A deliberate, reviewed error class (the sandbox scope refusal among them): its own status.
  if (isAppError(error)) {
    res.status(error.statusCode).json({
      code: error.code,
      message: error.expose ? error.message : "Request failed"
    });
    return;
  }

  // Logged, not returned. Echoing error.message here reintroduced inside this module
  // exactly what app-error.ts fixed app-wide: a Prisma failure would ship the datasource
  // URL — password included — to whoever made the request, and a constraint violation
  // would name the constrained columns. Nothing below a deliberate, reviewed error class
  // is safe to hand back.
  console.error(error);
  res.status(500).json({ message: "Internal server error" });
};

export const templatesController = {
  async listVoone(_req: Request, res: Response) {
    try {
      res.json(await templatesService.listVooneTemplates());
    } catch (error) {
      handleControllerError(error, res);
    }
  },

  async getVoone(req: Request, res: Response) {
    try {
      const { templateId } = templateParamsSchema.parse(req.params);
      const template = await templatesService.findVooneTemplateById(templateId);
      if (!template) {
        res.status(404).json({ message: "Voone template not found" });
        return;
      }
      res.json(template);
    } catch (error) {
      handleControllerError(error, res);
    }
  },

  async createVoone(req: Request, res: Response) {
    try {
      res
        .status(201)
        .json(
          await templatesService.createVooneTemplate(createVooneTemplateSchema.parse(req.body))
        );
    } catch (error) {
      handleControllerError(error, res);
    }
  },

  async updateVoone(req: Request, res: Response) {
    try {
      const { templateId } = templateParamsSchema.parse(req.params);
      res.json(
        await templatesService.updateVooneTemplate(
          templateId,
          updateVooneTemplateSchema.parse(req.body)
        )
      );
    } catch (error) {
      handleControllerError(error, res);
    }
  },

  async list(req: Request, res: Response) {
    try {
      res.json(await templatesService.listTemplates(await getScopedClinicId(req)));
    } catch (error) {
      handleControllerError(error, res);
    }
  },

  async listPresets(_req: Request, res: Response) {
    try {
      res.json(await templatesService.listPresets());
    } catch (error) {
      handleControllerError(error, res);
    }
  },

  async getCurrent(req: Request, res: Response) {
    try {
      const clinicId = await getScopedClinicId(req);

      res.json(await templatesService.findByClinicId(clinicId));
    } catch (error) {
      handleControllerError(error, res);
    }
  },

  async getById(req: Request, res: Response) {
    try {
      const clinicId = await getScopedClinicId(req);
      const { templateId } = templateParamsSchema.parse(req.params);

      res.json(await templatesService.findOwnedById(templateId, clinicId));
    } catch (error) {
      handleControllerError(error, res);
    }
  },

  async create(req: Request, res: Response) {
    try {
      const clinicId = await getScopedClinicId(req);
      const input = createTemplateSchema.parse(req.body);
      const template = await templatesService.createClinicTemplate(clinicId, input);

      res.status(201).json(template);
    } catch (error) {
      handleControllerError(error, res);
    }
  },

  async refreshCards(req: Request, res: Response) {
    try {
      const queued = await refreshClinicCards(await getScopedClinicId(req));

      res.json({ queued });
    } catch (error) {
      handleControllerError(error, res);
    }
  },

  async refreshStatus(req: Request, res: Response) {
    try {
      res.json(await getRefreshStatus(await getScopedClinicId(req)));
    } catch (error) {
      handleControllerError(error, res);
    }
  },

  async update(req: Request, res: Response) {
    try {
      const clinicId = await getScopedClinicId(req);
      const { templateId } = templateParamsSchema.parse(req.params);
      const input = updateTemplateSchema.parse(req.body);

      res.json(
        await templatesService.updateClinicTemplate(templateId, clinicId, input, getActor(req))
      );
    } catch (error) {
      handleControllerError(error, res);
    }
  }
};
