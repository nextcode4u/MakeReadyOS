import { stringify } from "csv-stringify/sync";
import { customExportHeaders } from "../lib/exportHeaders.js";
import { readyVacancyStatus } from "../lib/readyVacancyStatus.js";
import { archiveOccupiedTurn } from "../lib/archiveOccupiedTurn.js";
import { canAdjustRestoredAvailability, moveInCorrectionStatuses, moveInUndoAction, restoredAvailabilityAction, undoMoveIn } from "../lib/undoMoveIn.js";
import { leaseDateSchema, validateMergedLeaseDates } from "../lib/leaseDates.js";
import { inspectionDateOrToday, savedReportDraftSchema } from "../lib/finalWalkReport.js";
import { projectedTurnStart } from "../lib/turnStartProjection.js";
import { Prisma, UserRole } from "@prisma/client";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { scopedAllowedPropertyIds, assignableStaffRoles, canUpdateMakeReadyField } from "../lib/auth.js";
import { writeAuditLog } from "../lib/audit.js";
import { automationRuleInputSchema, validateRuleReferences } from "../lib/automationDefinition.js";
import { applyAutomationRules } from "../lib/automationAssignments.js";
import { renderPdfFromHtml } from "../lib/pdf.js";
import { prisma } from "../lib/prisma.js";
import { finalWalkCategory, pendingWalkStatuses, syncFinalWalks } from "../lib/finalWalks.js";
import { getTurnReadiness } from "../lib/turnReadiness.js";
import { awaitingFinalWalk, isTurnReady, repairsDone, tradeDone } from "../lib/turnStatus.js";
import { guardReadyMutation, lockTurnProperty, normalizeRepairCompletion, requestsInspection } from "../lib/turnMutationGuard.js";
import { notifyAssignedStaff, notifyPropertyRoles } from "../lib/notifications.js";
import { computeDerivedFields, editableFields, normalizeItemPatch, scopeFromMakeReadyStatus, startOfDay, withLiveTurnFields, type AutomationDefinition } from "../lib/board.js";
import { ALL_ACCESSIBLE_PROPERTIES_SCOPE_LABEL, propertyScopeLabel } from "../lib/reportScope.js";
import { evaluateAndPersistItemRisk, riskCategories } from "../lib/risk.js";
import { queueWebhookEvent } from "../lib/webhookQueue.js";
import { pondMilestones, recordPondCompletion } from "../lib/pondMilestones.js";

export const renewLeaseSchema = z.object({
  leaseEndDate: leaseDateSchema,
  leaseStartDate: leaseDateSchema.optional(),
}).strict();

const itemSortFields = [
  "boardGroup",
  "itemName",
  "unitNumber",
  "floorPlan",
  "applicant",
  "scopeLevel",
  "vacancyStatus",
  "moveInDate",
  "moveOutDate",
  "makeReadyDate",
  "vacatedDate",
  "flooringDate",
  "daysVacant",
  "daysUntilMoveIn",
  "riskScore",
  "riskLevel",
  "overdue",
  "moveInSoon",
  "assignedTech",
  "makeReadyStatus",
  "completionStatus",
  "cleaningStatus",
  "updatedAt",
  "createdAt",
] as const;

export const makeReadyQuerySchema = z.object({
  archiveState: z.enum(["active", "archived", "all"]).optional(),
  propertyId: z.string().optional(),
  boardGroup: z.string().optional(),
  section: z.string().optional(),
  boardSection: z.string().optional(),
  q: z.string().optional(),
  vacancyStatus: z.string().optional(),
  assignedTech: z.string().optional(),
  scopeLevel: z.string().optional(),
  makeReadyStatus: z.string().optional(),
  riskLevel: z.string().optional(),
  riskCategory: z.enum(riskCategories).optional(),
  moveInWindow: z.enum(["week", "7", "14"]).optional(),
  overdueOnly: z.enum(["true", "false"]).optional().transform((value) => value === "true"),
  missingDatesOnly: z.enum(["true", "false"]).optional().transform((value) => value === "true"),
  pestIssuesOnly: z.enum(["true", "false"]).optional().transform((value) => value === "true"),
  flooringNeededOnly: z.enum(["true", "false"]).optional().transform((value) => value === "true"),
  paintNeededOnly: z.enum(["true", "false"]).optional().transform((value) => value === "true"),
  moveInRiskOnly: z.enum(["true", "false"]).optional().transform((value) => value === "true"),
  customFieldFilters: z.string().optional(),
  sortBy: z.enum(itemSortFields).optional(),
  sortDirection: z.enum(["asc", "desc"]).default("asc"),
  updatedSince: z.coerce.date().optional(),
  limit: z.coerce.number().int().min(1).max(5000).optional(),
  offset: z.coerce.number().int().min(0).default(0),
  includeArchived: z.enum(["true", "false"]).optional().transform((value) => value === "true"),
});
const boardSectionTypes = new Set(["READY", "MAKE_READY", "DOWN", "ARCHIVE"]);
const customFieldOperatorsByType = {
  TEXT: ["contains", "equals", "empty", "notEmpty"],
  LONG_TEXT: ["contains", "empty", "notEmpty"],
  NUMBER: ["equals", "greaterThan", "lessThan", "empty", "notEmpty"],
  DATE: ["before", "after", "between", "empty", "notEmpty", "withinNextDays", "overdue"],
  SINGLE_SELECT: ["equals", "notEquals", "empty", "notEmpty"],
  MULTI_SELECT: ["contains", "notContains", "empty", "notEmpty"],
  BOOLEAN: ["isTrue", "isFalse", "empty", "notEmpty"],
  USER: ["equals", "empty", "notEmpty"],
} as const;
export const makeReadyCustomFieldFilterSchema = z.object({
  fieldId: z.string().min(1),
  operator: z.enum([
    "contains",
    "notContains",
    "equals",
    "notEquals",
    "empty",
    "notEmpty",
    "greaterThan",
    "lessThan",
    "before",
    "after",
    "between",
    "withinNextDays",
    "overdue",
    "isTrue",
    "isFalse",
  ]),
  value: z.union([z.string(), z.number(), z.boolean(), z.null()]).optional(),
  valueTo: z.string().nullable().optional(),
});
type CustomFieldFilterInput = z.infer<typeof makeReadyCustomFieldFilterSchema>;
type ItemSortField = (typeof itemSortFields)[number];

export const makeReadyCreateSchema = z.object({
  propertyId: z.string(),
  unitId: z.string().optional().nullable(),
  boardGroup: z.string(),
  itemName: z.string(),
  unitNumber: z.string(),
  floorPlan: z.string().optional().nullable(),
  vacancyStatus: z.string().optional().nullable(),
  moveOutDate: z.string().optional().nullable(),
  vacatedDate: z.string().optional().nullable(),
  makeReadyDate: z.string().optional().nullable(),
  moveInDate: z.string().optional().nullable(),
  applicant: z.string().optional().nullable(),
  assignedTech: z.string().optional().nullable(),
  scopeLevel: z.string().optional().nullable(),
  makeReadyStatus: z.string().optional().nullable(),
  completionStatus: z.string().optional().nullable(),
  cleaningStatus: z.string().optional().nullable(),
  notes: z.string().optional().nullable(),
});

export const makeReadyPatchSchema = z.record(z.string(), z.unknown());
const makeReadyExportQuerySchema = makeReadyQuerySchema
  .omit({ limit: true, offset: true, updatedSince: true })
  .extend({
    archiveState: z.enum(["active", "archived", "all"]).optional(),
  });
export const makeReadyBatchSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("ARCHIVE"), ids: z.array(z.string()).min(1).max(200) }),
  z.object({ action: z.literal("RESTORE"), ids: z.array(z.string()).min(1).max(200) }),
  z.object({ action: z.literal("ASSIGN_TECH"), ids: z.array(z.string()).min(1).max(200), value: z.string().trim().max(120).nullable() }),
  z.object({ action: z.literal("MOVE_GROUP"), ids: z.array(z.string()).min(1).max(200), boardGroup: z.string().trim().min(1).max(120) }),
  z.object({
    action: z.literal("SET_FIELD"),
    ids: z.array(z.string()).min(1).max(200),
    field: z.enum(["vacancyStatus", "scopeLevel", "makeReadyStatus", "completionStatus", "cleaningStatus"]),
    value: z.string().trim().max(80).nullable(),
  }),
]);

async function sectionFor(propertyId: string, key: string) {
  return prisma.boardSection.findFirst({ where: { propertyId, key, isActive: true } });
}

async function lifecycleSection(propertyId: string, type: "ARCHIVE" | "MAKE_READY" | "READY") {
  return prisma.boardSection.findFirst({ where: { propertyId, sectionType: type, isActive: true } });
}

function startOfWeek(date: Date) {
  const next = new Date(date);
  next.setHours(0, 0, 0, 0);
  next.setDate(next.getDate() - next.getDay());
  return next;
}

function moveInWindowFilter(value: "week" | "7" | "14" | undefined, now = new Date()): Prisma.DateTimeNullableFilter<"MakeReadyItem"> | undefined {
  if (!value) return undefined;
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const end = new Date(start);
  if (value === "week") {
    const weekStart = startOfWeek(now);
    const weekEnd = new Date(weekStart);
    weekEnd.setDate(weekEnd.getDate() + 7);
    return { gte: weekStart, lt: weekEnd };
  }
  end.setDate(end.getDate() + Number(value));
  return { gte: start, lte: end };
}

function itemOrderBy(sortBy: ItemSortField | undefined, sortDirection: "asc" | "desc"): Prisma.MakeReadyItemOrderByWithRelationInput[] {
  if (!sortBy) return [{ boardGroup: "asc" }, { moveInDate: "asc" }, { unitNumber: "asc" }, { id: "asc" }];
  return [{ [sortBy]: sortDirection }, { id: "asc" }];
}

function parseCustomFieldFilters(raw: string | undefined): CustomFieldFilterInput[] {
  if (!raw) return [];
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed)) throw new Error("Custom field filters must be an array");
  return parsed.map((filter) => makeReadyCustomFieldFilterSchema.parse(filter));
}

function isEmptyCustomValue(value: Prisma.JsonValue | undefined) {
  return value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0);
}

function customDateWithinNextDays(value: string, days: number, now = new Date()) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return false;
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const end = new Date(start);
  end.setDate(end.getDate() + days);
  return date >= start && date <= end;
}

function htmlEscape(value: unknown) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\"", "&quot;")
    .replaceAll("'", "&#39;");
}

function formatDisplayDate(value: Date | null | undefined) {
  return value ? value.toLocaleDateString() : "-";
}

function sanitizeFilename(filename: string) {
  return filename
    .replace(/[\\/:*?"<>|]+/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160);
}

async function makeReadyReportScopeLabel(propertyId: string | undefined) {
  if (!propertyId) return ALL_ACCESSIBLE_PROPERTIES_SCOPE_LABEL;
  const property = await prisma.property.findUnique({
    where: { id: propertyId },
    select: { code: true, name: true },
  });
  return propertyScopeLabel(property);
}

function unfinishedTurnWhere(): Prisma.MakeReadyItemWhereInput {
  const readyVacancies = ["VACANT READY", "VACANT_READY", "VACANT-READY", "VACANT LEASED READY", "VACANT_LEASED_READY", "VACANT-LEASED-READY", "VACANT NOT LEASED READY", "VACANT_NOT_LEASED_READY", "VACANT-NOT-LEASED-READY"];
  return { OR: [
    { makeReadyStatus: { in: ["FINAL WALK", "FINAL_WALK", "FINAL-WALK"], mode: "insensitive" } },
    { AND: [
      { OR: [{ vacancyStatus: null }, { vacancyStatus: { notIn: readyVacancies, mode: "insensitive" } }] },
      { OR: [{ completionStatus: null }, { completionStatus: { notIn: ["YES", "DONE", "COMPLETE", "COMPLETED"], mode: "insensitive" } }] },
    ] },
  ] };
}

function overdueWhere(): Prisma.MakeReadyItemWhereInput {
  return { AND: [unfinishedTurnWhere(), { makeReadyDate: { lt: startOfDay(new Date()) } }] };
}

function moveInRiskWhere(): Prisma.MakeReadyItemWhereInput {
  return {
    AND: [
      unfinishedTurnWhere(),
      { OR: [
        { moveInDate: moveInWindowFilter("7") },
        { moveInDate: { lt: prisma.makeReadyItem.fields.makeReadyDate } },
      ] },
    ],
  };
}

async function buildMakeReadyExportWhere(
  request: FastifyRequest,
  query: z.infer<typeof makeReadyExportQuerySchema>,
) {
  const propertyIds = scopedAllowedPropertyIds(request);
  if (query.propertyId && propertyIds !== null && !propertyIds.includes(query.propertyId)) {
    throw Object.assign(new Error("Property access denied"), { statusCode: 403 });
  }

  let boardGroupFilter = query.boardGroup ?? query.section;
  if (!boardGroupFilter && query.boardSection) {
    if (query.boardSection.startsWith("type:")) {
      const sectionType = query.boardSection.slice(5);
      if (!boardSectionTypes.has(sectionType)) {
        throw Object.assign(new Error("Invalid board section type"), { statusCode: 400 });
      }
      const sections = await prisma.boardSection.findMany({
        where: {
          isActive: true,
          sectionType,
          propertyId: query.propertyId ?? (propertyIds === null ? undefined : { in: propertyIds }),
        },
        select: { key: true },
      });
      boardGroupFilter = sections.length === 1 ? sections[0].key : undefined;
    } else {
      boardGroupFilter = query.boardSection;
    }
  }

  const andFilters: Prisma.MakeReadyItemWhereInput[] = [];
  if (query.boardSection?.startsWith("type:")) {
    const sectionType = query.boardSection.slice(5);
    if (!boardSectionTypes.has(sectionType)) {
      throw Object.assign(new Error("Invalid board section type"), { statusCode: 400 });
    }
    const sections = await prisma.boardSection.findMany({
      where: {
        isActive: true,
        sectionType,
        propertyId: query.propertyId ?? (propertyIds === null ? undefined : { in: propertyIds }),
      },
      select: { propertyId: true, key: true },
    });
    andFilters.push(sections.length
      ? { OR: sections.map((section) => ({ propertyId: section.propertyId, boardGroup: section.key })) }
      : { id: "__no_matching_section__" });
  }
  if (query.vacancyStatus === "__ntv__") {
    andFilters.push({ vacancyStatus: { startsWith: "NTV" } });
  } else if (query.vacancyStatus === "__vacant__") {
    andFilters.push({ vacancyStatus: { in: ["VACANT", "VACANT_NOT_LEASED", "VACANT_READY", "VACANT NOT LEASED READY", "VACANT NOT LEASED NOT READY"] } });
  } else if (query.vacancyStatus === "__vacant_leased__") {
    andFilters.push({ vacancyStatus: { in: ["VACANT LEASED", "VACANT_LEASED", "VACANT LEASED READY", "VACANT LEASED NOT READY"] } });
  } else if (query.vacancyStatus) {
    andFilters.push({ vacancyStatus: query.vacancyStatus });
  }
  if (query.assignedTech === "__unassigned__") {
    andFilters.push({ OR: [{ assignedTech: null }, { assignedTech: "" }] });
  } else if (query.assignedTech) {
    andFilters.push({ assignedTech: query.assignedTech });
  }
  if (query.scopeLevel) andFilters.push({ scopeLevel: query.scopeLevel });
  if (query.makeReadyStatus) andFilters.push({ makeReadyStatus: query.makeReadyStatus });
  if (query.riskLevel) andFilters.push({ riskLevel: query.riskLevel });
  if (query.riskCategory) andFilters.push({ riskReasons: { array_contains: [{ category: query.riskCategory }] } });
  if (query.moveInWindow) andFilters.push({ moveInDate: moveInWindowFilter(query.moveInWindow) });
  if (query.overdueOnly) andFilters.push(overdueWhere());
  if (query.missingDatesOnly) andFilters.push({ OR: [{ makeReadyDate: null }, { vacatedDate: null }] });
  if (query.pestIssuesOnly) andFilters.push({ pestStatus: { notIn: ["NONE", "TREATED"] } });
  if (query.flooringNeededOnly) andFilters.push({ floorsStatus: "REPLACE CARPET" });
  if (query.paintNeededOnly) andFilters.push({ paintStatus: { notIn: ["", "GOOD", "DONE", "COMPLETE", "COMPLETED", "NOT NEEDED", "NOT_NEEDED", "NOT-NEEDED", "N/A"], mode: "insensitive" } });
  if (query.moveInRiskOnly) {
    andFilters.push(moveInRiskWhere());
  }
  if (query.q) {
    andFilters.push({
      OR: [
        { unitNumber: { contains: query.q, mode: "insensitive" } },
        { itemName: { contains: query.q, mode: "insensitive" } },
        { applicant: { contains: query.q, mode: "insensitive" } },
        { assignedTech: { contains: query.q, mode: "insensitive" } },
      ],
    });
  }

  let customFieldFilters: CustomFieldFilterInput[] = [];
  try {
    customFieldFilters = parseCustomFieldFilters(query.customFieldFilters);
  } catch (error) {
    throw Object.assign(new Error(error instanceof Error ? error.message : "Invalid custom field filters"), { statusCode: 400 });
  }

  const where: Prisma.MakeReadyItemWhereInput = {
    propertyId: query.propertyId ?? (propertyIds === null ? undefined : { in: propertyIds }),
    boardGroup: query.boardSection?.startsWith("type:") ? undefined : boardGroupFilter,
    isArchived: query.archiveState === "archived" ? true : query.archiveState === "active" ? false : query.archiveState === "all" || query.includeArchived ? undefined : false,
    property: query.archiveState === "all" || query.archiveState === "archived" || query.includeArchived ? undefined : { isActive: true },
    AND: andFilters.length ? andFilters : undefined,
  };

  if (!customFieldFilters.length) {
    return where;
  }

  const matchingIds = await itemIdsMatchingCustomFilters(where, customFieldFilters);
  return { ...where, id: { in: matchingIds.length ? matchingIds : ["__no_matching_custom_field_filter__"] } };
}

async function getMakeReadyExportBundle(request: FastifyRequest, query: z.infer<typeof makeReadyExportQuerySchema>) {
  const where = await buildMakeReadyExportWhere(request, query);
  const items = await prisma.makeReadyItem.findMany({
    where,
    include: {
      property: true,
      customFieldValues: true,
    },
    orderBy: itemOrderBy(query.sortBy, query.sortDirection ?? "asc"),
  });

  const customFields = await prisma.customField.findMany({
    where: { module: "make-ready", isArchived: false },
    orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
  });

  const now = new Date();
  return { items: items.map(item => withLiveTurnFields(item, now)), customFields };
}

function buildMakeReadyReportHtml(
  items: Array<Prisma.MakeReadyItemGetPayload<{ include: { property: true; customFieldValues: true } }>>,
  scopeLabel: string,
) {
  const total = items.length;
  const overdue = items.filter((item) => item.overdue).length;
  const moveInSoon = items.filter((item) => item.moveInSoon).length;
  const highRisk = items.filter((item) => ["HIGH", "CRITICAL"].includes(item.riskLevel ?? "")).length;
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>Make Ready Board Report</title>
<style>
body{font-family:Arial,sans-serif;padding:24px;background:#f8fafc;color:#0f172a}
.report{display:grid;gap:20px}
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:12px}
.kpi,.card{background:#fff;border:1px solid #cbd5e1;border-radius:16px;padding:16px}
.kpi strong{display:block;font-size:28px}
table{width:100%;border-collapse:collapse;font-size:12px;background:#fff;border:1px solid #cbd5e1;border-radius:16px;overflow:hidden}
th,td{padding:10px 12px;border-bottom:1px solid #e2e8f0;text-align:left;vertical-align:top}
th{background:#e2e8f0;font-size:11px;text-transform:uppercase;letter-spacing:.04em;color:#334155}
.muted{color:#475569}
</style>
</head>
<body>
<div class="report">
  <h1>Make Ready Board Report</h1>
  <p class="muted">${htmlEscape(scopeLabel)} | Generated ${htmlEscape(new Date().toLocaleString())}</p>
  <div class="kpis">
    <div class="kpi"><strong>${total}</strong><span>Active turns</span></div>
    <div class="kpi"><strong>${overdue}</strong><span>Overdue</span></div>
    <div class="kpi"><strong>${moveInSoon}</strong><span>Move-in soon</span></div>
    <div class="kpi"><strong>${highRisk}</strong><span>High / critical risk</span></div>
  </div>
  <div class="card">
    <table>
      <thead>
        <tr>
          <th>Property</th>
          <th>Section</th>
          <th>Unit</th>
          <th>Vacancy</th>
          <th>Make Ready</th>
          <th>Move-In</th>
          <th>Assigned</th>
          <th>Risk</th>
          <th>Notes</th>
        </tr>
      </thead>
      <tbody>
        ${items.map((item) => `
          <tr>
            <td>${htmlEscape(item.property.code)}</td>
            <td>${htmlEscape(item.boardGroup)}</td>
            <td>${htmlEscape(item.unitNumber)}</td>
            <td>${htmlEscape(item.vacancyStatus ?? "-")}</td>
            <td>${htmlEscape(item.makeReadyStatus ?? "-")}</td>
            <td>${htmlEscape(formatDisplayDate(item.moveInDate))}</td>
            <td>${htmlEscape(item.assignedTech ?? "-")}</td>
            <td>${htmlEscape(item.riskLevel ?? "NONE")} / ${htmlEscape(item.riskScore ?? 0)}</td>
            <td class="muted">${htmlEscape(item.notes ?? "")}</td>
          </tr>
        `).join("")}
      </tbody>
    </table>
  </div>
</div>
</body></html>`;
}

function customFieldValueMatches(value: Prisma.JsonValue | undefined, filter: CustomFieldFilterInput, fieldType: string) {
  if (filter.operator === "empty") return isEmptyCustomValue(value);
  if (filter.operator === "notEmpty") return !isEmptyCustomValue(value);
  if (filter.operator === "isTrue") return value === true;
  if (filter.operator === "isFalse") return value === false;
  if (isEmptyCustomValue(value)) return false;

  if (filter.operator === "contains" && fieldType === "MULTI_SELECT") return Array.isArray(value) && value.includes(filter.value as never);
  if (filter.operator === "notContains" && fieldType === "MULTI_SELECT") return Array.isArray(value) && !value.includes(filter.value as never);
  if (filter.operator === "contains") return String(value).toLowerCase().includes(String(filter.value ?? "").toLowerCase());
  if (filter.operator === "equals") {
    return fieldType === "NUMBER"
      ? Number(value) === Number(filter.value)
      : String(value).toLowerCase() === String(filter.value ?? "").toLowerCase();
  }
  if (filter.operator === "notEquals") return String(value).toLowerCase() !== String(filter.value ?? "").toLowerCase();
  if (filter.operator === "greaterThan") return Number(value) > Number(filter.value);
  if (filter.operator === "lessThan") return Number(value) < Number(filter.value);

  if (fieldType === "DATE") {
    const date = new Date(String(value));
    if (Number.isNaN(date.getTime())) return false;
    const operand = typeof filter.value === "string" ? new Date(filter.value) : null;
    if (filter.operator === "before") return Boolean(operand && !Number.isNaN(operand.getTime()) && date < operand);
    if (filter.operator === "after") return Boolean(operand && !Number.isNaN(operand.getTime()) && date > operand);
    if (filter.operator === "between") {
      const end = filter.valueTo ? new Date(filter.valueTo) : null;
      return Boolean(operand && end && !Number.isNaN(operand.getTime()) && !Number.isNaN(end.getTime()) && date >= operand && date <= end);
    }
    if (filter.operator === "withinNextDays") return customDateWithinNextDays(String(value), Number(filter.value));
    if (filter.operator === "overdue") {
      const today = new Date();
      today.setHours(0, 0, 0, 0);
      return date < today;
    }
  }

  return false;
}

async function itemIdsMatchingCustomFilters(baseWhere: Prisma.MakeReadyItemWhereInput, filters: CustomFieldFilterInput[]) {
  if (filters.length === 0) return [];
  const fields = await prisma.customField.findMany({
    where: {
      id: { in: [...new Set(filters.map((filter) => filter.fieldId))] },
      module: "make-ready",
      isArchived: false,
      deletedAt: null,
    },
    include: { options: true },
  });
  const fieldsById = new Map(fields.map((field) => [field.id, field]));
  for (const filter of filters) {
    const field = fieldsById.get(filter.fieldId);
    if (!field) throw new Error("One or more custom field filters are unavailable");
    if (!(customFieldOperatorsByType[field.fieldType] as readonly string[]).includes(filter.operator)) {
      throw new Error(`Operator ${filter.operator} is not compatible with ${field.label}`);
    }
    if ((field.fieldType === "SINGLE_SELECT" || field.fieldType === "MULTI_SELECT") && filter.value) {
      const optionExists = field.options.some((option) => !option.isArchived && option.label === filter.value);
      if (!optionExists) throw new Error(`Option ${String(filter.value)} is unavailable for ${field.label}`);
    }
  }

  let matchingIds: Set<string> | null = null;
  for (const filter of filters) {
    const field = fieldsById.get(filter.fieldId)!;
    const values = await prisma.customFieldValue.findMany({
      where: {
        customFieldId: field.id,
        item: baseWhere,
      },
      select: { itemId: true, value: true },
    });
    let filterIds: Set<string>;
    if (filter.operator === "empty") {
      const baseItemIds = await prisma.makeReadyItem.findMany({
        where: baseWhere,
        select: { id: true },
      });
      const nonEmptyIds = new Set(values.filter((entry) => !isEmptyCustomValue(entry.value)).map((entry) => entry.itemId));
      filterIds = new Set(baseItemIds.map((item) => item.id).filter((id) => !nonEmptyIds.has(id)));
    } else {
      filterIds = new Set(
        values
          .filter((entry) => customFieldValueMatches(entry.value, filter, field.fieldType))
          .map((entry) => entry.itemId),
      );
    }
    matchingIds = matchingIds === null ? filterIds : new Set(Array.from(matchingIds as Set<string>).filter((id) => filterIds.has(id)));
    if (matchingIds.size === 0) break;
  }

  return [...(matchingIds ?? new Set<string>())];
}

async function isActiveStaffName(value: unknown, propertyIds: string[]) {
  if (value === null) return true;
  if (typeof value !== "string" || !value.trim()) return false;
  return Boolean(await prisma.user.findFirst({
    where: {
      fullName: value,
      isActive: true,
      role: { in: assignableStaffRoles },
      OR: [
        { role: UserRole.ADMIN },
        { AND: [...new Set(propertyIds)].map((propertyId) => ({ propertyAccess: { some: { propertyId } } })) },
      ],
    },
  }));
}

const statusTriggerFields = new Set([
  "status",
  "vacancyStatus",
  "completionStatus",
  "sheetrockStatus",
  "pestStatus",
  "pestTreated",
  "trashOutStatus",
  "floorsStatus",
  "makeReadyStatus",
  "cleaningStatus",
  "keysMadeStatus",
  "cabinetsStatus",
  "countertopsStatus",
  "appliancesStatus",
  "paintStatus",
  "doorsStatus",
  "scopeLevel",
]);

async function processItem(itemId: string, options: {
  triggerTypes: string[];
  request?: FastifyRequest;
}) {
  const item = await prisma.makeReadyItem.findUniqueOrThrow({
    where: { id: itemId },
    include: { customFieldValues: true },
  });

  const rules = await prisma.automationRule.findMany({
    where: {
      enabled: true,
      isArchived: false,
      triggerType: { in: options.triggerTypes },
      OR: [{ propertyId: null }, { propertyId: item.propertyId }],
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });

  const definitions: AutomationDefinition[] = [];
  for (const rule of rules) {
    const parsed = automationRuleInputSchema.safeParse({
      name: rule.name,
      description: rule.description,
      enabled: rule.enabled,
      triggerType: rule.triggerType,
      propertyId: rule.propertyId,
      conditions: rule.conditions,
      actions: rule.actions,
    });
    if (!parsed.success) continue;
    try {
      await validateRuleReferences(parsed.data.conditions, parsed.data.actions, parsed.data.propertyId);
    } catch {
      continue;
    }
    definitions.push({
      id: rule.id,
      name: rule.name,
      enabled: rule.enabled,
      conditions: parsed.data.conditions,
      actions: parsed.data.actions,
    });
  }

  const derived = computeDerivedFields(item);
  const customValues = Object.fromEntries(item.customFieldValues.map((value) => [value.customFieldId, value.value]));
  const { next, logs, customFieldUpdates, auditNotes, actionSummaries } = await applyAutomationRules({ ...item, ...derived }, definitions, customValues);
  const automationPatch: Record<string, unknown> = {};
  for (const field of editableFields) {
    if (next[field] !== item[field]) {
      automationPatch[field] = next[field] ?? null;
    }
  }
  if (String((automationPatch.pestStatus ?? item.pestStatus) ?? "").trim().toUpperCase() === "NONE") {
    automationPatch.pestTreated = null;
  }

  const outcome = await prisma.$transaction(async db => {
    await lockTurnProperty(db, item.propertyId);
    const current = await db.makeReadyItem.findUniqueOrThrow({ where: { id: itemId }, include: { property: { select: { isActive: true } } } });
    const currentRules = await db.automationRule.findMany({
      where: { id: { in: rules.map(rule => rule.id) } },
      select: { id: true, enabled: true, isArchived: true, updatedAt: true },
    });
    const staleRules = rules.some(rule => !currentRules.some(fresh => fresh.id === rule.id && fresh.enabled && !fresh.isArchived && fresh.updatedAt.getTime() === rule.updatedAt.getTime()));
    if (current.isArchived || !current.property.isActive || current.updatedAt.getTime() !== item.updatedAt.getTime() || staleRules) {
      return { updated: current, blocked: "Automation skipped: item or rule changed after evaluation, or is no longer active.", skipHistory: true };
    }
    const patch = normalizeItemPatch(automationPatch);
    normalizeRepairCompletion(current, patch);
    try {
      // A later rule must not hide an earlier forbidden readiness transition.
      const matchedRuleIds = new Set(logs.map(log => log.ruleId));
      for (const definition of definitions.filter(rule => matchedRuleIds.has(rule.id))) {
        for (const action of definition.actions) {
          if (action.type !== "setField") continue;
          const intendedPatch: Record<string, unknown> = { [action.field]: action.value };
          normalizeRepairCompletion(current, intendedPatch);
          await guardReadyMutation(db, current, intendedPatch, options.request?.currentUser?.fullName ?? "Automation");
        }
      }
      await guardReadyMutation(db, current, patch, options.request?.currentUser?.fullName ?? "Automation");
    } catch (error) {
      if ((error as { statusCode?: number })?.statusCode !== 409) throw error;
      return { updated: current, blocked: error instanceof Error ? error.message : "Readiness checks blocked this automation.", skipHistory: false };
    }
    const updated = await db.makeReadyItem.update({
      where: { id: itemId },
      data: {
        ...computeDerivedFields({ ...next,
          makeReadyStatus: typeof patch.makeReadyStatus === "string" ? patch.makeReadyStatus : next.makeReadyStatus,
          completionStatus: typeof patch.completionStatus === "string" ? patch.completionStatus : next.completionStatus,
        }),
        ...patch,
        priority: typeof next.priority === "number" ? next.priority : item.priority,
      },
    });
    return { updated, blocked: null, skipHistory: false };
  });
  const { updated, blocked } = outcome;
  if (blocked) {
    if (outcome.skipHistory) {
      options.request?.log.warn({ itemId, ruleIds: rules.map(rule => rule.id) }, blocked);
      return updated;
    }
    // The initiating edit has already saved; reject the automation, not that edit.
    if (logs.length) await prisma.automationRun.createMany({ data: logs.map(log => ({
      ruleId: log.ruleId, itemId, success: false, message: blocked,
      context: { unitNumber: updated.unitNumber, triggerTypes: options.triggerTypes, skippedActionSummaries: actionSummaries.get(log.ruleId) ?? [] },
    })) });
    return updated;
  }
  if (updated.completionStatus !== item.completionStatus || updated.makeReadyStatus !== item.makeReadyStatus || updated.paintStatus !== item.paintStatus || updated.cleaningStatus !== item.cleaningStatus) {
    await syncFinalWalks(updated.propertyId, updated.id);
  }

  if (updated.assignedTech && updated.assignedTech !== item.assignedTech) {
    await notifyAssignedStaff({
      assignedTech: updated.assignedTech,
      propertyId: updated.propertyId,
      itemId: updated.id,
      category: "ASSIGNMENT",
      title: "Make-ready assignment updated",
      message: `${updated.unitNumber} has been assigned to you by automation.`,
      dedupeKey: `assignment:${updated.id}:${updated.assignedTech}:automation`,
    });
    await queueWebhookEvent({
      eventType: "item.assigned",
      propertyId: updated.propertyId,
      itemId: updated.id,
      actorUserId: options.request?.currentUser?.id ?? null,
      data: {
        id: updated.id,
        unitNumber: updated.unitNumber,
        assignedTech: updated.assignedTech,
        source: "automation",
      },
    });
  }

  for (const update of customFieldUpdates) {
    const field = await prisma.customField.findFirst({
      where: { id: update.fieldId, module: "make-ready", isArchived: false },
    });
    if (!field) continue;
    if (update.value === null) {
      await prisma.customFieldValue.deleteMany({
        where: { customFieldId: field.id, itemId: updated.id },
      });
    } else {
      await prisma.customFieldValue.upsert({
        where: { customFieldId_itemId: { customFieldId: field.id, itemId: updated.id } },
        create: { customFieldId: field.id, itemId: updated.id, value: update.value as Prisma.InputJsonValue },
        update: { value: update.value as Prisma.InputJsonValue },
      });
    }
  }

  if (logs.length > 0) {
    await prisma.automationRun.createMany({
      data: logs.map((log) => ({
        ruleId: log.ruleId,
        itemId: updated.id,
        message: log.message,
        success: true,
        context: {
          itemName: updated.itemName,
          unitNumber: updated.unitNumber,
          triggerTypes: options.triggerTypes,
          actionSummaries: actionSummaries.get(log.ruleId) ?? [],
        },
      })),
    });
  }

  for (const note of auditNotes) {
    await writeAuditLog({
      request: options.request,
      propertyId: updated.propertyId,
      entityType: "MAKE_READY_ITEM",
      entityId: updated.id,
      action: "AUTOMATION_ACTIVITY_NOTE",
      message: note.message,
      metadata: { ruleId: note.ruleId, unitNumber: updated.unitNumber },
    });
  }

  return updated;
}

export async function makeReadyRoutes(app: FastifyInstance) {
  app.get("/pond/milestones", async (request, reply) => {
    const { propertyId } = z.object({ propertyId: z.string().min(1).optional() }).parse(request.query);
    const allowed = scopedAllowedPropertyIds(request);
    if (propertyId && allowed !== null && !allowed.includes(propertyId)) {
      reply.code(403);
      return { message: "Property access denied" };
    }
    const properties = await prisma.property.findMany({
      where: { isActive: true, id: propertyId ?? (allowed === null ? undefined : { in: allowed }) },
      select: { id: true, name: true, code: true, _count: { select: { pondTurnCompletions: true } } },
      orderBy: { code: "asc" },
    });
    return { milestones: pondMilestones, properties: properties.map(property => ({
      id: property.id, name: property.name, code: property.code, completedTurns: property._count.pondTurnCompletions,
    })) };
  });
  app.get("/make-ready-items", async (request, reply) => {
    const user = request.currentUser!;
    const parsedQuery = makeReadyQuerySchema.safeParse(request.query);
    if (!parsedQuery.success) {
      reply.code(400);
      return { message: "Invalid make-ready item query", issues: parsedQuery.error.issues };
    }
    const query = parsedQuery.data;
    const propertyIds = scopedAllowedPropertyIds(request);

    if (propertyIds !== null && propertyIds.length === 0) {
      reply.header("x-total-count", "0");
      reply.header("x-limit", String(query.limit ?? 0));
      reply.header("x-offset", String(query.offset));
      reply.header("x-has-more", "false");
      reply.header("x-next-offset", "");
      return [];
    }
    if (query.propertyId && propertyIds !== null && !propertyIds.includes(query.propertyId)) {
      reply.code(403);
      return { message: "Property access denied" };
    }

    let boardGroupFilter = query.boardGroup ?? query.section;
    if (!boardGroupFilter && query.boardSection) {
      if (query.boardSection.startsWith("type:")) {
        const sectionType = query.boardSection.slice(5);
        if (!boardSectionTypes.has(sectionType)) {
          reply.code(400);
          return { message: "Invalid board section type" };
        }
        const sections = await prisma.boardSection.findMany({
          where: {
            isActive: true,
            sectionType,
            propertyId: query.propertyId ?? (propertyIds === null ? undefined : { in: propertyIds }),
          },
          select: { key: true },
        });
        boardGroupFilter = sections.length === 1 ? sections[0].key : undefined;
        if (sections.length > 1) {
          // Multiple properties can share a section type with different keys. Use OR below instead.
        }
      } else {
        boardGroupFilter = query.boardSection;
      }
    }

    const andFilters: Prisma.MakeReadyItemWhereInput[] = [];
    if (query.boardSection?.startsWith("type:")) {
      const sectionType = query.boardSection.slice(5);
      if (!boardSectionTypes.has(sectionType)) {
        reply.code(400);
        return { message: "Invalid board section type" };
      }
      const sections = await prisma.boardSection.findMany({
        where: {
          isActive: true,
          sectionType,
          propertyId: query.propertyId ?? (propertyIds === null ? undefined : { in: propertyIds }),
        },
        select: { propertyId: true, key: true },
      });
      andFilters.push(sections.length
        ? { OR: sections.map((section) => ({ propertyId: section.propertyId, boardGroup: section.key })) }
        : { id: "__no_matching_section__" });
    }
    if (query.vacancyStatus === "__ntv__") {
      andFilters.push({ vacancyStatus: { startsWith: "NTV" } });
    } else if (query.vacancyStatus === "__vacant__") {
      andFilters.push({ vacancyStatus: { in: ["VACANT", "VACANT_NOT_LEASED", "VACANT_READY", "VACANT NOT LEASED READY", "VACANT NOT LEASED NOT READY"] } });
    } else if (query.vacancyStatus === "__vacant_leased__") {
      andFilters.push({ vacancyStatus: { in: ["VACANT LEASED", "VACANT_LEASED", "VACANT LEASED READY", "VACANT LEASED NOT READY"] } });
    } else if (query.vacancyStatus) {
      andFilters.push({ vacancyStatus: query.vacancyStatus });
    }
    if (query.assignedTech === "__unassigned__") {
      andFilters.push({ OR: [{ assignedTech: null }, { assignedTech: "" }] });
    } else if (query.assignedTech) {
      andFilters.push({ assignedTech: query.assignedTech });
    }
    if (query.scopeLevel) andFilters.push({ scopeLevel: query.scopeLevel });
    if (query.makeReadyStatus) andFilters.push({ makeReadyStatus: query.makeReadyStatus });
    if (query.riskLevel) andFilters.push({ riskLevel: query.riskLevel });
    if (query.riskCategory) andFilters.push({ riskReasons: { array_contains: [{ category: query.riskCategory }] } });
    if (query.moveInWindow) andFilters.push({ moveInDate: moveInWindowFilter(query.moveInWindow) });
    if (query.overdueOnly) andFilters.push(overdueWhere());
    if (query.missingDatesOnly) andFilters.push({ OR: [{ makeReadyDate: null }, { vacatedDate: null }] });
    if (query.pestIssuesOnly) andFilters.push({ pestStatus: { notIn: ["NONE", "TREATED"] } });
    if (query.flooringNeededOnly) andFilters.push({ floorsStatus: "REPLACE CARPET" });
    if (query.paintNeededOnly) andFilters.push({ paintStatus: { notIn: ["", "GOOD", "DONE", "COMPLETE", "COMPLETED", "NOT NEEDED", "NOT_NEEDED", "NOT-NEEDED", "N/A"], mode: "insensitive" } });
    if (query.moveInRiskOnly) {
      andFilters.push(moveInRiskWhere());
    }

    const searchFilter: Prisma.MakeReadyItemWhereInput | undefined = query.q
      ? {
          OR: [
            { unitNumber: { contains: query.q, mode: "insensitive" } },
            { itemName: { contains: query.q, mode: "insensitive" } },
            { applicant: { contains: query.q, mode: "insensitive" } },
            { assignedTech: { contains: query.q, mode: "insensitive" } },
          ],
        }
      : undefined;
    if (searchFilter) andFilters.push(searchFilter);

    let customFieldFilters: CustomFieldFilterInput[] = [];
    try {
      customFieldFilters = parseCustomFieldFilters(query.customFieldFilters);
    } catch (error) {
      reply.code(400);
      return { message: error instanceof Error ? error.message : "Invalid custom field filters" };
    }

    const where: Prisma.MakeReadyItemWhereInput = {
      propertyId: query.propertyId ?? (propertyIds === null ? undefined : { in: propertyIds }),
      boardGroup: query.boardSection?.startsWith("type:") ? undefined : boardGroupFilter,
      isArchived: query.archiveState === "archived" ? true : query.archiveState === "active" ? false : query.archiveState === "all" || query.includeArchived ? undefined : false,
      property: query.archiveState === "archived" || query.archiveState === "all" || query.includeArchived ? undefined : { isActive: true },
      updatedAt: query.updatedSince ? { gte: query.updatedSince } : undefined,
      AND: andFilters.length ? andFilters : undefined,
    };
    let finalWhere = where;
    if (customFieldFilters.length) {
      let matchingIds: string[];
      try {
        matchingIds = await itemIdsMatchingCustomFilters(where, customFieldFilters);
      } catch (error) {
        reply.code(400);
        return { message: error instanceof Error ? error.message : "Invalid custom field filters" };
      }
      finalWhere = { ...where, id: { in: matchingIds.length ? matchingIds : ["__no_matching_custom_field_filter__"] } };
    }
    const [items, total] = await Promise.all([
      prisma.makeReadyItem.findMany({
        where: finalWhere,
        include: {
          property: { include: { operatingCalendar: true } },
          unit: { include: { floorPlanRecord: true } },
          customFieldValues: true,
        },
        orderBy: itemOrderBy(query.sortBy, query.sortDirection),
        skip: query.offset,
        take: query.limit,
      }),
      prisma.makeReadyItem.count({ where: finalWhere }),
    ]);

    reply.header("x-total-count", String(total));
    reply.header("x-limit", String(query.limit ?? total));
    reply.header("x-offset", String(query.offset));
    reply.header("x-has-more", String(query.limit ? query.offset + items.length < total : false));
    reply.header("x-next-offset", query.limit && query.offset + items.length < total ? String(query.offset + items.length) : "");
    return items.map((item) => ({
      ...withLiveTurnFields(item),
      projectedTurnStartDate: projectedTurnStart(item, item.property.operatingCalendar),
    }));
  });

  app.get("/make-ready-items/:id", async (request, reply) => {
    const { id } = z.object({ id: z.string() }).parse(request.params);
    const propertyIds = scopedAllowedPropertyIds(request);
    const item = await prisma.makeReadyItem.findUnique({
      where: { id },
      include: {
        property: { include: { operatingCalendar: true } },
        unit: { include: { floorPlanRecord: true } },
        customFieldValues: true,
      },
    });

    if (!item || (!item.isArchived && !item.property.isActive)) {
      reply.code(404);
      return { message: "Item not found" };
    }

    if (propertyIds !== null && !propertyIds.includes(item.propertyId)) {
      reply.code(403);
      return { message: "Property access denied" };
    }

    return {
      ...withLiveTurnFields(item),
      projectedTurnStartDate: projectedTurnStart(item, item.property.operatingCalendar),
      canAdjustRestoredAvailability: (request.currentUser!.role === UserRole.ADMIN || request.currentUser!.role === UserRole.MANAGER)
        && item.unit?.isActive === true && item.unit.propertyId === item.propertyId && item.unit.occupancyStatus === item.vacancyStatus
        && await canAdjustRestoredAvailability(prisma, item),
    };
  });

  app.post("/make-ready-items", async (request, reply) => {
    const user = request.currentUser!;
    if (!(user.role === UserRole.ADMIN || user.role === UserRole.MANAGER)) {
      reply.code(403);
      return { message: "Insufficient permissions" };
    }

    const payload = makeReadyCreateSchema.parse(request.body);
    const propertyIds = scopedAllowedPropertyIds(request);

    if (propertyIds !== null && !propertyIds.includes(payload.propertyId)) {
      reply.code(403);
      return { message: "Property access denied" };
    }

    const property = await prisma.property.findFirst({
      where: { id: payload.propertyId, isActive: true },
    });
    if (!property) {
      reply.code(400);
      return { message: "Select an active property" };
    }

    let outgoingResidentName: string | null = null;
    if (payload.unitId) {
      const unit = await prisma.unit.findFirst({
        where: { id: payload.unitId, propertyId: payload.propertyId, isActive: true },
      });
      if (!unit) {
        reply.code(400);
        return { message: "Select an active unit at the chosen property" };
      }
      outgoingResidentName = unit.currentResidentName;
      const existingActiveTurn = await prisma.makeReadyItem.findFirst({
        where: {
          propertyId: payload.propertyId,
          unitId: payload.unitId,
          isArchived: false,
        },
        orderBy: [{ updatedAt: "desc" }],
      });
      if (existingActiveTurn) {
        reply.code(409);
        return {
          message: `Unit ${existingActiveTurn.unitNumber} already has an active turn. Open or archive that turn before starting a new one.`,
          existingItem: {
            id: existingActiveTurn.id,
            unitNumber: existingActiveTurn.unitNumber,
            boardGroup: existingActiveTurn.boardGroup,
            makeReadyStatus: existingActiveTurn.makeReadyStatus,
            assignedTech: existingActiveTurn.assignedTech,
            moveInDate: existingActiveTurn.moveInDate?.toISOString() ?? null,
            updatedAt: existingActiveTurn.updatedAt.toISOString(),
          },
        };
      }
    }
    if (payload.assignedTech !== undefined && !(await isActiveStaffName(payload.assignedTech, [payload.propertyId]))) {
      reply.code(400);
      return { message: "Select an active staff member with access to the target property" };
    }
    if (!(await sectionFor(payload.propertyId, payload.boardGroup))) {
      reply.code(400);
      return { message: "Select a configured section at the chosen property" };
    }

    const item = await prisma.makeReadyItem.create({
      data: {
        propertyId: payload.propertyId,
        unitId: payload.unitId ?? null,
        boardGroup: payload.boardGroup,
        itemName: payload.itemName,
        unitNumber: payload.unitNumber,
        floorPlan: payload.floorPlan ?? null,
        vacancyStatus: payload.vacancyStatus ?? null,
        moveOutDate: payload.moveOutDate ? new Date(payload.moveOutDate) : null,
        vacatedDate: payload.vacatedDate ? new Date(payload.vacatedDate) : null,
        makeReadyDate: payload.makeReadyDate ? new Date(payload.makeReadyDate) : null,
        moveInDate: payload.moveInDate ? new Date(payload.moveInDate) : null,
        applicant: payload.applicant ?? null,
        outgoingResidentName,
        assignedTech: payload.assignedTech ?? null,
        scopeLevel: scopeFromMakeReadyStatus(payload.makeReadyStatus) ?? payload.scopeLevel ?? null,
        makeReadyStatus: payload.makeReadyStatus ?? null,
        completionStatus: payload.completionStatus ?? null,
        cleaningStatus: payload.cleaningStatus ?? null,
        notes: payload.notes ?? null,
      },
    });

    const processed = await processItem(item.id, {
      triggerTypes: ["ITEM_CREATED"],
      request,
    });
    await writeAuditLog({
      request,
      actorUserId: user.id,
      propertyId: processed.propertyId,
      entityType: "MAKE_READY_ITEM",
      entityId: processed.id,
      action: "BOARD_ITEM_CREATED",
      message: `Created make-ready item ${processed.unitNumber}`,
      metadata: {
        boardGroup: processed.boardGroup,
      },
    });
    if (processed.assignedTech) {
      await notifyAssignedStaff({
        assignedTech: processed.assignedTech, propertyId: processed.propertyId, itemId: processed.id,
        category: "ASSIGNMENT", title: "New make-ready assignment",
        message: `${processed.unitNumber} has been assigned to you.`,
        dedupeKey: `assignment:${processed.id}:${processed.assignedTech}`,
      });
    }
    await queueWebhookEvent({
      eventType: "item.created",
      propertyId: processed.propertyId,
      itemId: processed.id,
      actorUserId: user.id,
      data: {
        id: processed.id,
        unitNumber: processed.unitNumber,
        boardGroup: processed.boardGroup,
        vacancyStatus: processed.vacancyStatus,
        assignedTech: processed.assignedTech,
      },
    });
    if (processed.assignedTech) {
      await queueWebhookEvent({
        eventType: "item.assigned",
        propertyId: processed.propertyId,
        itemId: processed.id,
        actorUserId: user.id,
        data: {
          id: processed.id,
          unitNumber: processed.unitNumber,
          assignedTech: processed.assignedTech,
        },
      });
    }
    await evaluateAndPersistItemRisk(processed.id, { notify: true });
    reply.code(201);
    return processed;
  });

  app.post("/make-ready-items/batch", async (request, reply) => {
    const user = request.currentUser!;
    if (user.role !== UserRole.ADMIN && user.role !== UserRole.MANAGER) {
      reply.code(403);
      return { message: "Manager or admin access required for batch changes" };
    }
    const payload = makeReadyBatchSchema.parse(request.body);
    const propertyIds = scopedAllowedPropertyIds(request);
    const items = await prisma.makeReadyItem.findMany({ where: { id: { in: payload.ids } }, orderBy: { id: "asc" } });
    if (items.length !== new Set(payload.ids).size) {
      reply.code(404);
      return { message: "One or more selected items were not found" };
    }
    if (propertyIds !== null && items.some((item) => !propertyIds.includes(item.propertyId))) {
      reply.code(403);
      return { message: "Property access denied for one or more selected items" };
    }
    if (payload.action === "SET_FIELD" && payload.value) {
      const option = await prisma.labelDefinition.findFirst({
        where: {
          fieldKey: payload.field,
          value: payload.value,
          isArchived: false,
        },
      });
      if (!option) {
        reply.code(400);
        return { message: "Select an active option for the batch status update" };
      }
    }
    if (payload.action === "ASSIGN_TECH" && !(await isActiveStaffName(payload.value, items.map((item) => item.propertyId)))) {
      reply.code(400);
      return { message: "Select an active staff member with access to every selected property" };
    }
    if (payload.action === "MOVE_GROUP") {
      const invalidTarget = await Promise.all(items.map((item) => sectionFor(item.propertyId, payload.boardGroup)));
      if (invalidTarget.some((section) => !section)) {
        reply.code(400);
        return { message: "Move target must be a configured section at every selected item's property" };
      }
    }

    let data: Prisma.MakeReadyItemUpdateManyMutationInput;
    if (payload.action === "ARCHIVE" || payload.action === "RESTORE") {
      const archiving = payload.action === "ARCHIVE";
      const targets = await Promise.all(items.map(item => lifecycleSection(item.propertyId, archiving ? "ARCHIVE" : "MAKE_READY")));
      if (targets.some(target => !target)) {
        reply.code(409);
        return { message: `Required ${payload.action.toLowerCase()} section is not configured for a selected property` };
      }
      const archivedAt = archiving ? new Date() : null;
      await prisma.$transaction(items.map((item, index) => prisma.makeReadyItem.update({
        where: { id: item.id },
        data: { boardGroup: targets[index]!.key, isArchived: archiving, archivedAt },
      })));
      for (const item of items) {
        await notifyAssignedStaff({
          assignedTech: item.assignedTech, propertyId: item.propertyId, itemId: item.id,
          category: "BATCH_CHANGE", title: `Item ${payload.action === "ARCHIVE" ? "archived" : "restored"}`,
          message: `${item.unitNumber} was ${payload.action.toLowerCase()}d in a batch update.`,
        });
      }
      data = {};
    }
    else if (payload.action === "ASSIGN_TECH") data = { assignedTech: payload.value };
    else if (payload.action === "MOVE_GROUP") {
      const target = await sectionFor(items[0].propertyId, payload.boardGroup);
      const archiving = target?.sectionType === "ARCHIVE";
      data = {
        boardGroup: payload.boardGroup,
        isArchived: archiving,
        archivedAt: archiving ? new Date() : null,
      };
    }
    else data = normalizeItemPatch({ [payload.field]: payload.value });

    const updated = (payload.action === "ARCHIVE" || payload.action === "RESTORE")
      ? { count: items.length }
      : await prisma.$transaction(async db => {
        for (const propertyId of [...new Set(items.map(item => item.propertyId))].sort()) await lockTurnProperty(db, propertyId);
        const currentItems = await db.makeReadyItem.findMany({ where: { id: { in: payload.ids } }, orderBy: { id: "asc" } });
        if (currentItems.length !== items.length) throw Object.assign(new Error("Selected turns changed. Reload before retrying."), { statusCode: 409 });
        for (const current of currentItems) {
          const next = { ...data };
          normalizeRepairCompletion(current, next);
          await guardReadyMutation(db, current, next, user.fullName);
          await archiveOccupiedTurn(db, current, next);
          await db.makeReadyItem.update({ where: { id: current.id }, data: next });
        }
        return { count: currentItems.length };
      }, { timeout: 30000 });
    if (payload.action === "SET_FIELD" && ["completionStatus", "makeReadyStatus", "cleaningStatus"].includes(payload.field)) {
      for (const item of items) await syncFinalWalks(item.propertyId, item.id);
    }
    if (payload.action === "ASSIGN_TECH" && payload.value) {
      for (const item of items) {
        await notifyAssignedStaff({
          assignedTech: payload.value, propertyId: item.propertyId, itemId: item.id,
          category: "ASSIGNMENT", title: "Assignment updated",
          message: `${item.unitNumber} has been assigned to you.`,
          dedupeKey: `assignment:${item.id}:${payload.value}`,
        });
      }
    }
    if (payload.action === "MOVE_GROUP") {
      for (const item of items) {
        await notifyAssignedStaff({
          assignedTech: item.assignedTech, propertyId: item.propertyId, itemId: item.id,
          category: "BATCH_CHANGE", title: "Section changed",
          message: `${item.unitNumber} was moved to another board section.`,
        });
      }
    }
    if (payload.action !== "ARCHIVE" && payload.action !== "RESTORE") {
      for (const item of items) {
        await evaluateAndPersistItemRisk(item.id, { notify: true });
      }
    }
    await writeAuditLog({
      request,
      actorUserId: user.id,
      entityType: "MAKE_READY_ITEM_BATCH",
      action: `BOARD_ITEMS_BATCH_${payload.action}`,
      message: `${payload.action.replace("_", " ").toLowerCase()} applied to ${updated.count} make-ready items`,
      metadata: {
        itemIds: payload.ids,
        field: payload.action === "SET_FIELD" ? payload.field : undefined,
        value: "value" in payload ? payload.value : undefined,
        boardGroup: payload.action === "MOVE_GROUP" ? payload.boardGroup : undefined,
      },
    });
    return { ok: true, count: updated.count };
  });

  app.patch("/make-ready-items/:id", async (request, reply) => {
    const user = request.currentUser!;
    const { id } = z.object({ id: z.string() }).parse(request.params);
    const payload = makeReadyPatchSchema.parse(request.body);
    const propertyIds = scopedAllowedPropertyIds(request);
    const existing = await prisma.makeReadyItem.findUnique({
      where: { id },
    });
    const previousAssignedTech = existing?.assignedTech;

    if (!existing) {
      reply.code(404);
      return { message: "Item not found" };
    }

    if (propertyIds !== null && !propertyIds.includes(existing.propertyId)) {
      reply.code(403);
      return { message: "Property access denied" };
    }

    const changedKeys = Object.keys(payload);

    if (user.role === UserRole.VIEWER) {
      reply.code(403);
      return { message: "Insufficient permissions" };
    }

    const disallowed = changedKeys.filter((field) => !canUpdateMakeReadyField(user, field));
    if (disallowed.length > 0) {
      reply.code(403);
      return { message: `${user.role} role cannot edit fields: ${disallowed.join(", ")}` };
    }
    if ("assignedTech" in payload && !(await isActiveStaffName(payload.assignedTech, [existing.propertyId]))) {
      reply.code(400);
      return { message: "Select an active staff member with access to the target property" };
    }

    const requestedInspection = await prisma.$transaction(async db => {
      await lockTurnProperty(db, existing.propertyId);
      const current = await db.makeReadyItem.findUniqueOrThrow({ where: { id } });
      const data = normalizeItemPatch(payload);
      normalizeRepairCompletion(current, data);
      await guardReadyMutation(db, current, data, user.fullName);
      await archiveOccupiedTurn(db, current, data);
      const requested = requestsInspection(current, data);
      await db.makeReadyItem.update({ where: { id }, data });
      return requested;
    });

    const triggerTypes = ["ITEM_UPDATED"];
    if (changedKeys.some((key) => key.endsWith("Date"))) triggerTypes.push("DATE_FIELD_CHANGED");
    if (changedKeys.some((key) => statusTriggerFields.has(key))) triggerTypes.push("STATUS_FIELD_CHANGED");
    const updated = await processItem(id, { triggerTypes, request });
    if (changedKeys.some(key => ["makeReadyStatus", "completionStatus", "paintStatus", "cleaningStatus"].includes(key))) await syncFinalWalks(updated.propertyId, updated.id);
    if (requestedInspection) {
      await syncFinalWalks(updated.propertyId, updated.id);
      const namedInspector = await prisma.workAssignmentBlock.count({ where: { itemId: updated.id, category: finalWalkCategory, status: { in: pendingWalkStatuses } } });
      if (!namedInspector) await notifyPropertyRoles({
        propertyId: updated.propertyId,
        itemId: updated.id,
        roles: [UserRole.ADMIN, UserRole.MANAGER],
        category: "ITEM_LIFECYCLE",
        title: "Final walk needed",
        message: `${updated.unitNumber} needs a final walk and has no named inspector. Please assign an inspection team.`,
        dedupeKey: `final-walk-needed:${updated.id}`,
      });
      await writeAuditLog({
        request,
        actorUserId: user.id,
        propertyId: updated.propertyId,
        entityType: "MAKE_READY_ITEM",
        entityId: updated.id,
        action: "BOARD_ITEM_FINAL_WALK_REQUESTED",
        message: `${updated.unitNumber} was marked complete and moved to Final Walk.`,
        metadata: { changedKeys, role: user.role },
      });
    }
    await writeAuditLog({
      request,
      actorUserId: user.id,
      propertyId: updated.propertyId,
      entityType: "MAKE_READY_ITEM",
      entityId: updated.id,
      action: "BOARD_ITEM_UPDATED",
      message: `Updated make-ready item ${updated.unitNumber}`,
      metadata: {
        changedKeys,
        role: user.role,
      },
    });
    if (changedKeys.includes("assignedTech") && updated.assignedTech && updated.assignedTech !== previousAssignedTech) {
      await notifyAssignedStaff({
        assignedTech: updated.assignedTech, propertyId: updated.propertyId, itemId: updated.id,
        category: "ASSIGNMENT", title: "Assignment updated", message: `${updated.unitNumber} has been assigned to you.`,
        dedupeKey: `assignment:${updated.id}:${updated.assignedTech}`,
      });
    }
    await queueWebhookEvent({
      eventType: "item.updated",
      propertyId: updated.propertyId,
      itemId: updated.id,
      actorUserId: user.id,
      data: {
        id: updated.id,
        unitNumber: updated.unitNumber,
        changedKeys,
        boardGroup: updated.boardGroup,
        vacancyStatus: updated.vacancyStatus,
        assignedTech: updated.assignedTech,
      },
    });
    if (changedKeys.includes("assignedTech") && updated.assignedTech && updated.assignedTech !== previousAssignedTech) {
      await queueWebhookEvent({
        eventType: "item.assigned",
        propertyId: updated.propertyId,
        itemId: updated.id,
        actorUserId: user.id,
        data: {
          id: updated.id,
          unitNumber: updated.unitNumber,
          previousAssignedTech,
          assignedTech: updated.assignedTech,
        },
      });
    }
    if (changedKeys.some((key) => ["makeReadyDate", "moveInDate", "vacatedDate"].includes(key)) && updated.assignedTech) {
      await notifyAssignedStaff({
        assignedTech: updated.assignedTech, propertyId: updated.propertyId, itemId: updated.id,
        category: "SCHEDULE", title: "Schedule changed", message: `A scheduling date changed for ${updated.unitNumber}.`,
      });
    }
    if (changedKeys.some((key) => statusTriggerFields.has(key)) && updated.assignedTech) {
      await notifyAssignedStaff({
        assignedTech: updated.assignedTech, propertyId: updated.propertyId, itemId: updated.id,
        category: "STATUS_CHANGE", title: "Work status changed", message: `A status was updated for ${updated.unitNumber}.`,
      });
    }
    await evaluateAndPersistItemRisk(updated.id, { notify: true });

    await syncFinalWalks(updated.propertyId, updated.id);
    return updated;
  });

  app.post("/make-ready-items/:id/reopen-final-walk", async (request, reply) => {
    const user = request.currentUser!;
    if (![UserRole.ADMIN, UserRole.MANAGER].some(role => role === user.role)) return reply.code(403).send({ message: "Manager or admin access required" });
    const { id } = z.object({ id: z.string() }).parse(request.params);
    const { reason } = z.object({ reason: z.string().trim().min(10).max(1000) }).strict().parse(request.body);
    const existing = await prisma.makeReadyItem.findUnique({ where: { id } });
    if (!existing) return reply.code(404).send({ message: "Item not found" });
    const propertyIds = scopedAllowedPropertyIds(request);
    if (propertyIds !== null && !propertyIds.includes(existing.propertyId)) return reply.code(403).send({ message: "Property access denied" });
    const section = await lifecycleSection(existing.propertyId, "MAKE_READY");
    if (!section) return reply.code(409).send({ message: "Make Ready section is not configured for this property" });
    await prisma.$transaction(async db => {
      await lockTurnProperty(db, existing.propertyId);
      const current = await db.makeReadyItem.findUniqueOrThrow({ where: { id } });
      const property = await db.property.findUnique({ where: { id: current.propertyId } });
      const downSection = await db.boardSection.findFirst({ where: { propertyId: current.propertyId, key: current.boardGroup, sectionType: "DOWN" } });
      const vacancy = String(current.vacancyStatus ?? "").trim().toUpperCase().replace(/[\s-]+/g, "_");
      if (current.isArchived || downSection || !property?.isActive || !["VACANT_READY", "VACANT_NOT_READY", "VACANT_LEASED_READY", "VACANT_NOT_LEASED_READY", "VACANT_LEASED_NOT_READY", "VACANT_NOT_LEASED_NOT_READY"].includes(vacancy)) {
        throw Object.assign(new Error("Only active vacant units can be reopened for final walk. Occupied, model, down and archived units cannot be reopened here."), { statusCode: 409 });
      }
      if (!isTurnReady(current)) throw Object.assign(new Error("This unit is already pending completion. Refresh to see its current final-walk status."), { statusCode: 409 });
      if (!repairsDone(current) || !tradeDone(current.paintStatus) || !tradeDone(current.cleaningStatus)) throw Object.assign(new Error("Finish repairs, painting and cleaning before reopening for final walk. Use Done or Not needed for trades."), { statusCode: 409 });
      await db.makeReadyItem.update({ where: { id }, data: {
        completionStatus: "NO", boardGroup: section.key,
        vacancyStatus: vacancy.includes("NOT_LEASED") ? "VACANT NOT LEASED NOT READY" : vacancy.includes("LEASED") ? "VACANT LEASED NOT READY" : "VACANT NOT READY",
      } });
      await db.auditLog.create({ data: {
        actorUserId: user.id, propertyId: current.propertyId, entityType: "MAKE_READY_ITEM", entityId: id,
        action: "BOARD_ITEM_REOPENED_FOR_FINAL_WALK", message: `${current.unitNumber} reopened for final walk: ${reason}`,
        metadata: { reason, previous: { completionStatus: current.completionStatus, vacancyStatus: current.vacancyStatus, boardGroup: current.boardGroup } },
      } });
    });
    await syncFinalWalks(existing.propertyId, id);
    const assigned = await prisma.workAssignmentBlock.findFirst({ where: { itemId: id, category: finalWalkCategory, status: { in: pendingWalkStatuses } } });
    if (!assigned) await notifyPropertyRoles({ propertyId: existing.propertyId, itemId: id, roles: [UserRole.ADMIN, UserRole.MANAGER], category: "ITEM_LIFECYCLE", title: "Final walk needs an inspector", message: `${existing.unitNumber} was reopened for final walk. Configure an eligible independent inspector in the property's final-walk team.` });
    await evaluateAndPersistItemRisk(id, { notify: true });
    await queueWebhookEvent({ eventType: "item.updated", propertyId: existing.propertyId, itemId: id, actorUserId: user.id, data: { id, action: "reopened-for-final-walk" } });
    return { assigned: Boolean(assigned) };
  });

  app.post("/make-ready-items/:id/mark-ready", async (request, reply) => {
    const user = request.currentUser!;
    const input = z.object({ overrideReason: z.string().trim().min(10).max(1000).optional() }).strict().safeParse(request.body ?? {});
    if (!input.success) return reply.code(400).send({ message: "Provide an override reason of 10 to 1000 characters, or use normal sign-off." });
    const overrideReason = input.data.overrideReason;
    if (overrideReason && user.role !== UserRole.ADMIN && user.role !== UserRole.MANAGER) {
      return reply.code(403).send({ message: "Only managers and admins can override full completion." });
    }
    if (![UserRole.ADMIN, UserRole.MANAGER, UserRole.LEASING, UserRole.TECH].some(role => role === user.role)) {
      reply.code(403);
      return { message: "Manager or admin access required" };
    }
    const { id } = z.object({ id: z.string() }).parse(request.params);
    const existing = await prisma.makeReadyItem.findUnique({ where: { id } });
    if (!existing) {
      reply.code(404);
      return { message: "Item not found" };
    }
    const propertyIds = scopedAllowedPropertyIds(request);
    if (propertyIds !== null && !propertyIds.includes(existing.propertyId)) {
      reply.code(403);
      return { message: "Property access denied" };
    }
    const readySection = await lifecycleSection(existing.propertyId, "READY");
    if (!readySection) {
      reply.code(409);
      return { message: "Ready Units section is not configured for this property" };
    }
    await prisma.$transaction(async db => {
    await db.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${existing.propertyId}), 824018)::text`;
    const current = await db.makeReadyItem.findUniqueOrThrow({ where: { id }, include: { finalWalkReportDraft: true } });
    const property = await db.property.findUnique({ where: { id: current.propertyId }, select: { isActive: true } });
    if (current.isArchived || !property?.isActive) throw Object.assign(new Error("Restore the unit and property before marking it ready."), { statusCode: 409 });
    if (user.role !== UserRole.ADMIN && user.role !== UserRole.MANAGER) {
      const assigned = await db.workAssignmentBlock.findFirst({ where: { itemId: id, category: finalWalkCategory, assignedUserId: user.id, status: { in: pendingWalkStatuses } } });
      if (!assigned || !awaitingFinalWalk(current) || current.isArchived) throw Object.assign(new Error("Only the assigned inspector can sign off this pending final walk"), { statusCode: 403 });
    }
    // Date only an existing inspection during explicit approval, never a board read.
    // Any later blocker rolls this write back with the approval transaction.
    if (!overrideReason) {
      await db.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${id}), 824020)::text`;
      const saved = savedReportDraftSchema.safeParse(current.finalWalkReportDraft?.payload);
      if (saved.success && !saved.data.value.inspectionDate) {
        const calendar = await db.operatingCalendar.findUnique({ where: { propertyId: current.propertyId }, select: { timezone: true } });
        const inspectionDate = inspectionDateOrToday("", undefined, calendar?.timezone);
        const payload = { ...saved.data, version: saved.data.version + 1, updatedAt: new Date().toISOString(), value: { ...saved.data.value, inspectionDate } };
        await db.finalWalkReportDraft.update({ where: { itemId: id }, data: { payload } });
        await db.auditLog.create({ data: { actorUserId: user.id, propertyId: current.propertyId, entityType: "MAKE_READY_ITEM", entityId: id, action: "FINAL_WALK_DATE_ASSIGNED", message: "Assigned the property-local inspection date during Ready approval", metadata: { inspectionDate, version: payload.version } } });
      }
    }
    const blockers = await getTurnReadiness(db, id, user.fullName);
    if (blockers.length && !overrideReason) throw Object.assign(new Error(`Cannot mark ready: ${blockers.slice(0, 8).join("; ")}${blockers.length > 8 ? `; plus ${blockers.length - 8} more. Review completion blockers in turn details.` : ""}`), { statusCode: 409 });
    const readyData = {
        boardGroup: readySection.key,
        isArchived: false,
        archivedAt: null,
        completionStatus: "YES",
        makeReadyStatus: "DONE",
        overdue: false,
        moveInSoon: false,
        vacancyStatus: readyVacancyStatus(current.vacancyStatus),
    };
    await archiveOccupiedTurn(db, current, readyData);
    await db.makeReadyItem.update({ where: { id }, data: readyData });
    await db.workAssignmentBlock.updateMany({ where: { itemId: id, category: finalWalkCategory, status: { in: pendingWalkStatuses } }, data: { status: overrideReason ? "CANCELED" : "DONE" } });
    if (!overrideReason && !isTurnReady(current)) await recordPondCompletion(db, current);
    if (overrideReason) await db.auditLog.create({ data: {
      actorUserId: user.id, propertyId: current.propertyId, entityType: "MAKE_READY_ITEM", entityId: id,
      action: "BOARD_ITEM_COMPLETION_OVERRIDDEN",
      message: `${current.unitNumber} was marked fully complete by administrative override: ${overrideReason}`,
      metadata: { reason: overrideReason, role: user.role, bypassedBlockers: blockers,
        previous: { completionStatus: current.completionStatus, makeReadyStatus: current.makeReadyStatus,
          paintStatus: current.paintStatus, cleaningStatus: current.cleaningStatus, vacancyStatus: current.vacancyStatus, boardGroup: current.boardGroup } },
    } });
    });
    // Do not let status automations undo an explicit administrative correction.
    const item = overrideReason ? await prisma.makeReadyItem.findUniqueOrThrow({ where: { id } }) : await processItem(id, { triggerTypes: ["STATUS_FIELD_CHANGED"], request });
    await evaluateAndPersistItemRisk(item.id, { notify: true });
    await writeAuditLog({
      request,
      actorUserId: user.id,
      propertyId: item.propertyId,
      entityType: "MAKE_READY_ITEM",
      entityId: item.id,
      action: "BOARD_ITEM_MARKED_READY",
      message: item.isArchived ? `${item.unitNumber} was marked ready; the occupied turn was archived.` : `${item.unitNumber} was marked ready and moved to Ready Units.`,
    });
    await notifyAssignedStaff({
      assignedTech: item.assignedTech,
      propertyId: item.propertyId,
      itemId: item.id,
      category: "ITEM_LIFECYCLE",
      title: "Unit marked ready",
      message: item.isArchived ? `${item.unitNumber} was marked ready; the occupied turn was archived.` : `${item.unitNumber} was marked ready and moved to Ready Units.`,
      dedupeKey: `marked-ready:${item.id}`,
    });
    await queueWebhookEvent({
      eventType: "item.updated",
      propertyId: item.propertyId,
      itemId: item.id,
      actorUserId: user.id,
      data: {
        id: item.id,
        unitNumber: item.unitNumber,
        boardGroup: item.boardGroup,
        vacancyStatus: item.vacancyStatus,
        makeReadyStatus: item.makeReadyStatus,
        completionStatus: item.completionStatus,
      },
    });
    return item;
  });

  app.post("/make-ready-items/:id/renew", async (request, reply) => {
    const user = request.currentUser!;
    if (user.role !== UserRole.ADMIN && user.role !== UserRole.MANAGER) {
      return reply.code(403).send({ message: "Manager or admin access required" });
    }
    const parsed = renewLeaseSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ message: "Provide a valid leaseEndDate and optional leaseStartDate in YYYY-MM-DD format", issues: parsed.error.issues });
    const payload = parsed.data;
    const { id } = z.object({ id: z.string() }).parse(request.params);
    const existing = await prisma.makeReadyItem.findUnique({ where: { id } });
    if (!existing) return reply.code(404).send({ message: "Item not found" });
    const propertyIds = scopedAllowedPropertyIds(request);
    if (propertyIds !== null && !propertyIds.includes(existing.propertyId)) {
      return reply.code(403).send({ message: "Property access denied" });
    }
    return prisma.$transaction(async db => {
      await lockTurnProperty(db, existing.propertyId);
      const current = await db.makeReadyItem.findUniqueOrThrow({ where: { id } });
      if (current.propertyId !== existing.propertyId) throw Object.assign(new Error("Item property changed; reload and retry."), { statusCode: 409 });
      const property = await db.property.findUnique({ where: { id: current.propertyId }, select: { isActive: true } });
      if (current.isArchived || !property?.isActive) throw Object.assign(new Error("Restore the turn and property before renewing."), { statusCode: 409 });
      const unit = current.unitId ? await db.unit.findUnique({ where: { id: current.unitId } }) : null;
      if (!unit || unit.propertyId !== current.propertyId) throw Object.assign(new Error("Renewal requires a linked unit in this property."), { statusCode: 409 });
      const otherTurn = await db.makeReadyItem.findFirst({ where: { unitId: unit.id, isArchived: false, id: { not: id } } });
      if (otherTurn) throw Object.assign(new Error("Another active turn exists for this unit; resolve it before renewing."), { statusCode: 409 });
      const dates = {
        currentResidentLeaseEndDate: payload.leaseEndDate,
        ...(payload.leaseStartDate !== undefined ? { currentResidentLeaseStartDate: payload.leaseStartDate } : {}),
      };
      validateMergedLeaseDates(unit, dates);
      if (unit.currentResidentLeaseEndDate && payload.leaseEndDate < unit.currentResidentLeaseEndDate) {
        throw Object.assign(new Error("Renewal cannot shorten the existing lease end date; use unit editing for historical corrections."), { statusCode: 400 });
      }
      const patch = { vacancyStatus: "OCCUPIED" };
      await archiveOccupiedTurn(db, current, patch, true);
      await db.unit.update({ where: { id: unit.id }, data: dates });
      const item = await db.makeReadyItem.update({
        where: { id }, data: patch,
        include: { property: true, unit: { include: { floorPlanRecord: true } }, customFieldValues: true },
      });
      await writeAuditLog({
        request, actorUserId: user.id, propertyId: current.propertyId,
        entityType: "MAKE_READY_ITEM", entityId: id, action: "BOARD_ITEM_RENEWED",
        message: `${current.unitNumber} lease renewed; obsolete turn archived without completing repairs.`,
        metadata: { unitId: unit.id,
          previousLeaseStartDate: unit.currentResidentLeaseStartDate?.toISOString() ?? null,
          previousLeaseEndDate: unit.currentResidentLeaseEndDate?.toISOString() ?? null,
          leaseStartDate: (payload.leaseStartDate ?? unit.currentResidentLeaseStartDate)?.toISOString() ?? null,
          leaseEndDate: payload.leaseEndDate.toISOString() },
      }, db);
      return item;
    });
  });

  app.post("/make-ready-items/:id/archive", async (request, reply) => {
    const user = request.currentUser!;
    if (user.role !== UserRole.ADMIN && user.role !== UserRole.MANAGER) {
      reply.code(403);
      return { message: "Manager or admin access required" };
    }
    const { id } = z.object({ id: z.string() }).parse(request.params);
    const existing = await prisma.makeReadyItem.findUnique({ where: { id } });
    if (!existing) {
      reply.code(404);
      return { message: "Item not found" };
    }
    const propertyIds = scopedAllowedPropertyIds(request);
    if (propertyIds !== null && !propertyIds.includes(existing.propertyId)) {
      reply.code(403);
      return { message: "Property access denied" };
    }
    const archiveSection = await lifecycleSection(existing.propertyId, "ARCHIVE");
    if (!archiveSection) {
      reply.code(409);
      return { message: "Archive section is not configured for this property" };
    }
    const item = await prisma.makeReadyItem.update({
      where: { id },
      data: { boardGroup: archiveSection.key, isArchived: true, archivedAt: new Date() },
      include: { property: true, unit: { include: { floorPlanRecord: true } }, customFieldValues: true },
    });
    await notifyAssignedStaff({
      assignedTech: item.assignedTech, propertyId: item.propertyId, itemId: item.id,
      category: "BATCH_CHANGE", title: "Item archived", message: `${item.unitNumber} moved to Archive.`,
    });
    await writeAuditLog({
      request,
      actorUserId: user.id,
      propertyId: item.propertyId,
      entityType: "MAKE_READY_ITEM",
      entityId: item.id,
      action: "BOARD_ITEM_ARCHIVED",
      message: `Archived make-ready item ${item.unitNumber}`,
    });
    await queueWebhookEvent({
      eventType: "item.archived",
      propertyId: item.propertyId,
      itemId: item.id,
      actorUserId: user.id,
      data: {
        id: item.id,
        unitNumber: item.unitNumber,
        boardGroup: item.boardGroup,
        archivedAt: item.archivedAt?.toISOString() ?? null,
      },
    });
    return item;
  });

  app.post("/make-ready-items/:id/undo-move-in", async (request, reply) => {
    const user = request.currentUser!;
    if (user.role !== UserRole.ADMIN && user.role !== UserRole.MANAGER) {
      return reply.code(403).send({ message: "Manager or admin access required" });
    }
    const input = z.object({ vacancyStatus: z.enum(moveInCorrectionStatuses), confirmedVacant: z.literal(true) }).strict().safeParse(request.body);
    if (!input.success) return reply.code(400).send({ message: "Confirm the unit is vacant and choose its availability status." });
    const { id } = z.object({ id: z.string() }).parse(request.params);
    const existing = await prisma.makeReadyItem.findUnique({ where: { id }, select: { propertyId: true } });
    if (!existing) return reply.code(404).send({ message: "Item not found" });
    const propertyIds = scopedAllowedPropertyIds(request);
    if (propertyIds !== null && !propertyIds.includes(existing.propertyId)) return reply.code(403).send({ message: "Property access denied" });
    return prisma.$transaction(async db => {
      await lockTurnProperty(db, existing.propertyId);
      const current = await db.makeReadyItem.findUnique({ where: { id } });
      if (!current || current.propertyId !== existing.propertyId) {
        throw Object.assign(new Error("The turn changed. Reload before retrying."), { statusCode: 409 });
      }
      const correction = await undoMoveIn(db, current, input.data.vacancyStatus);
      await writeAuditLog({
        request, actorUserId: user.id, propertyId: current.propertyId,
        entityType: "MAKE_READY_ITEM", entityId: id, action: correction.adjusted ? restoredAvailabilityAction : moveInUndoAction,
        message: `${current.unitNumber}: ${correction.adjusted ? "restored availability corrected to" : "incorrect Occupied status corrected; original turn restored as"} ${correction.vacancyStatus}. No new inspection sign-off was recorded.`,
        metadata: { ...correction, previousVacancyStatus: current.vacancyStatus, previousBoardGroup: current.boardGroup, previousCompletionStatus: current.completionStatus, previousArchivedAt: current.archivedAt?.toISOString() ?? null },
      }, db);
      return { id, vacancyStatus: correction.vacancyStatus, adjusted: correction.adjusted };
    });
  });

  app.post("/make-ready-items/:id/restore", async (request, reply) => {
    const user = request.currentUser!;
    if (user.role !== UserRole.ADMIN && user.role !== UserRole.MANAGER) {
      reply.code(403);
      return { message: "Manager or admin access required" };
    }
    const { id } = z.object({ id: z.string() }).parse(request.params);
    const existing = await prisma.makeReadyItem.findUnique({ where: { id } });
    if (!existing) {
      reply.code(404);
      return { message: "Item not found" };
    }
    const propertyIds = scopedAllowedPropertyIds(request);
    if (propertyIds !== null && !propertyIds.includes(existing.propertyId)) {
      reply.code(403);
      return { message: "Property access denied" };
    }
    const makeReadySection = await lifecycleSection(existing.propertyId, "MAKE_READY");
    if (!makeReadySection) {
      reply.code(409);
      return { message: "Make Ready section is not configured for this property" };
    }
    const item = await prisma.makeReadyItem.update({
      where: { id },
      data: { boardGroup: makeReadySection.key, isArchived: false, archivedAt: null },
      include: { property: true, unit: { include: { floorPlanRecord: true } }, customFieldValues: true },
    });
    await notifyAssignedStaff({
      assignedTech: item.assignedTech, propertyId: item.propertyId, itemId: item.id,
      category: "BATCH_CHANGE", title: "Item restored", message: `${item.unitNumber} returned to Make Ready.`,
    });
    await writeAuditLog({
      request,
      actorUserId: user.id,
      propertyId: item.propertyId,
      entityType: "MAKE_READY_ITEM",
      entityId: item.id,
      action: "BOARD_ITEM_RESTORED",
      message: `Restored make-ready item ${item.unitNumber}`,
    });
    await queueWebhookEvent({
      eventType: "item.restored",
      propertyId: item.propertyId,
      itemId: item.id,
      actorUserId: user.id,
      data: {
        id: item.id,
        unitNumber: item.unitNumber,
        boardGroup: item.boardGroup,
      },
    });
    return item;
  });

  app.get("/calendar", async (request, reply) => {
    const user = request.currentUser!;
    const query = z
      .object({
        field: z.enum(["moveOutDate", "vacatedDate", "makeReadyDate", "moveInDate", "flooringDate"]).default("moveInDate"),
        propertyId: z.string().optional(),
      })
      .parse(request.query);
    const propertyIds = scopedAllowedPropertyIds(request);

    if (propertyIds !== null && propertyIds.length === 0) {
      return [];
    }
    if (query.propertyId && propertyIds !== null && !propertyIds.includes(query.propertyId)) {
      reply.code(403);
      return { message: "Property access denied" };
    }

    const items = await prisma.makeReadyItem.findMany({
      where: {
        propertyId: query.propertyId ?? (propertyIds === null ? undefined : { in: propertyIds }),
        isArchived: false,
        property: { isActive: true },
        [query.field]: {
          not: null,
        },
      } as never,
      include: {
        property: true,
        customFieldValues: true,
      },
      orderBy: {
        [query.field]: "asc",
      },
    });

    const now = new Date();
    return items.map(item => withLiveTurnFields(item, now)).map((item) => ({
      id: item.id,
      title: item.itemName,
      unitNumber: item.unitNumber,
      boardGroup: item.boardGroup,
      propertyCode: item.property.code,
      date: item[query.field],
      moveInSoon: item.moveInSoon,
      overdue: item.overdue,
      paintStatus: item.paintStatus,
      vacancyStatus: item.vacancyStatus,
    }));
  });

  app.get("/export/make-ready.csv", async (request, reply) => {
    const query = makeReadyExportQuerySchema.parse(request.query);
    const { items, customFields } = await getMakeReadyExportBundle(request, query);
    const scopeLabel = await makeReadyReportScopeLabel(query.propertyId);

    const baseRows = items.map((item) => ({
        property: item.property.code,
        boardGroup: item.boardGroup,
        unitNumber: item.unitNumber,
        floorPlan: item.floorPlan ?? "",
        applicant: item.applicant ?? "",
        vacancyStatus: item.vacancyStatus ?? "",
        moveOutDate: item.moveOutDate?.toISOString().slice(0, 10) ?? "",
        vacatedDate: item.vacatedDate?.toISOString().slice(0, 10) ?? "",
        makeReadyDate: item.makeReadyDate?.toISOString().slice(0, 10) ?? "",
        moveInDate: item.moveInDate?.toISOString().slice(0, 10) ?? "",
        riskLevel: item.riskLevel,
        riskScore: item.riskScore,
        riskReasons: Array.isArray(item.riskReasons) ? item.riskReasons.map((reason) => typeof reason === "object" && reason && "message" in reason ? String((reason as { message?: unknown }).message) : String(reason)).join(" | ") : "",
        assignedTech: item.assignedTech ?? "",
        scopeLevel: item.scopeLevel ?? "",
        paintStatus: item.paintStatus ?? "",
        doorsStatus: item.doorsStatus ?? "",
        completionStatus: item.completionStatus ?? "",
        sheetrockStatus: item.sheetrockStatus ?? "",
        pestStatus: item.pestStatus ?? "",
        pestTreated: item.pestTreated ?? "",
        trashOutStatus: item.trashOutStatus ?? "",
        floorsStatus: item.floorsStatus ?? "",
        flooringDate: item.flooringDate?.toISOString().slice(0, 10) ?? "",
        makeReadyStatus: item.makeReadyStatus ?? "",
        cleaningStatus: item.cleaningStatus ?? "",
        keysMadeStatus: item.keysMadeStatus ?? "",
        cabinetsStatus: item.cabinetsStatus ?? "",
        countertopsStatus: item.countertopsStatus ?? "",
        appliancesStatus: item.appliancesStatus ?? "",
        notes: item.notes ?? "",
      }));
    const customHeaders = customExportHeaders(customFields, Object.keys(baseRows[0] ?? {}));
    const csv = stringify(
      baseRows.map((row, index) => ({
        ...row,
        ...Object.fromEntries(customFields.map((field) => {
          const customValue = items[index].customFieldValues.find((value) => value.customFieldId === field.id)?.value;
          return [customHeaders.get(field.id)!, Array.isArray(customValue) ? customValue.join(", ") : customValue ?? ""];
        })),
      })),
      { header: true, escape_formulas: true },
    );

    reply.header("content-type", "text/csv; charset=utf-8");
    reply.header("content-disposition", `attachment; filename="${sanitizeFilename(`makereadyos-${scopeLabel}-make-ready-board.csv`)}"`);
    return reply.send(csv);
  });

  app.get("/export/make-ready.html", async (request, reply) => {
    const query = makeReadyExportQuerySchema.parse(request.query);
    const { items } = await getMakeReadyExportBundle(request, query);
    const scopeLabel = await makeReadyReportScopeLabel(query.propertyId);
    reply.header("content-type", "text/html; charset=utf-8");
    return reply.send(buildMakeReadyReportHtml(items, scopeLabel));
  });

  app.get("/export/make-ready.pdf", async (request, reply) => {
    const query = makeReadyExportQuerySchema.parse(request.query);
    const { items } = await getMakeReadyExportBundle(request, query);
    const scopeLabel = await makeReadyReportScopeLabel(query.propertyId);
    const pdf = await renderPdfFromHtml(buildMakeReadyReportHtml(items, scopeLabel));
    reply.header("content-type", "application/pdf");
    reply.header("content-disposition", `inline; filename="${sanitizeFilename(`makereadyos-${scopeLabel}-make-ready-board.pdf`)}"`);
    return reply.send(pdf);
  });
}
