import type { MakeReadyItem, Prisma } from "@prisma/client";
import { computeDerivedFields } from "./board.js";

export const moveInCorrectionStatuses = [
  "VACANT LEASED READY",
  "VACANT LEASED NOT READY",
  "VACANT NOT LEASED READY",
  "VACANT NOT LEASED NOT READY",
] as const;
type VacancyStatus = typeof moveInCorrectionStatuses[number];
export const moveInUndoAction = "BOARD_ITEM_MOVE_IN_UNDONE";
export const restoredAvailabilityAction = "BOARD_ITEM_RESTORED_AVAILABILITY_CORRECTED";

export async function canAdjustRestoredAvailability(
  db: Pick<Prisma.TransactionClient, "auditLog">,
  current: Pick<MakeReadyItem, "id" | "propertyId" | "unitId" | "isArchived" | "vacancyStatus" | "boardGroup" | "completionStatus">,
) {
  if (!current.unitId || current.isArchived || !moveInCorrectionStatuses.some(status => status === current.vacancyStatus)) return false;
  const correction = await db.auditLog.findFirst({
    where: { propertyId: current.propertyId, entityType: "MAKE_READY_ITEM", entityId: current.id,
      action: { in: [moveInUndoAction, restoredAvailabilityAction] } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { metadata: true },
  });
  const previous = correction?.metadata;
  if (!previous || typeof previous !== "object" || Array.isArray(previous)) return false;
  // Earlier undo records always cleared completion but did not record the resulting value.
  const completion = "completionStatus" in previous ? previous.completionStatus : "NO";
  return previous.unitId === current.unitId && previous.vacancyStatus === current.vacancyStatus
    && previous.boardGroup === current.boardGroup && completion === current.completionStatus;
}

function conflict(message: string): never {
  throw Object.assign(new Error(message), { statusCode: 409 });
}

// Run inside the property lifecycle lock. The caller records the audit event in
// the same transaction so neither the directory nor the turn can change alone.
export async function undoMoveIn(db: Prisma.TransactionClient, current: MakeReadyItem, vacancyStatus: VacancyStatus) {
  const previousVacancy = current.vacancyStatus;
  const adjusting = previousVacancy !== "OCCUPIED";
  if (!current.unitId || !previousVacancy || (adjusting && !(await canAdjustRestoredAvailability(db, current)))) {
    conflict("Only an occupied turn or an unchanged availability correction from Undo move-in can be corrected this way.");
  }
  if (previousVacancy === vacancyStatus) conflict("Choose a different availability status.");
  const property = await db.property.findUnique({ where: { id: current.propertyId }, select: { isActive: true } });
  const unit = await db.unit.findFirst({ where: { id: current.unitId, propertyId: current.propertyId, isActive: true }, select: { id: true, occupancyStatus: true, updatedAt: true } });
  if (!property?.isActive || unit?.occupancyStatus !== previousVacancy) {
    conflict(adjusting ? "The unit and turn no longer show the same availability. Refresh the unit before retrying."
      : "The property and unit must be active and the directory must still show Occupied. Refresh the unit before retrying.");
  }
  const other = await db.makeReadyItem.findFirst({ where: {
    propertyId: current.propertyId,
    unitId: unit.id,
    id: { not: current.id },
    OR: [{ isArchived: false }, { createdAt: { gte: current.createdAt } }],
  }, select: { id: true } });
  if (other) conflict("Another active or newer turn exists for this unit. Review its history before undoing move-in.");
  const ready = vacancyStatus === "VACANT LEASED READY" || vacancyStatus === "VACANT NOT LEASED READY";
  const section = await db.boardSection.findFirst({
    where: { propertyId: current.propertyId, sectionType: ready ? "READY" : "MAKE_READY", isActive: true },
    select: { key: true },
  });
  if (!section) conflict(ready ? "A Ready Units section must be configured for this property." : "A Make Ready section must be configured for this property.");

  const unitUpdate = await db.unit.updateMany({
    where: { id: unit.id, propertyId: current.propertyId, updatedAt: unit.updatedAt, occupancyStatus: previousVacancy, isActive: true },
    data: {
      occupancyStatus: vacancyStatus,
      ...(adjusting ? {} : {
        currentResidentName: null, currentResidentMoveInDate: null,
        currentResidentLeaseStartDate: null, currentResidentLeaseEndDate: null,
      }),
    },
  });
  if (unitUpdate.count !== 1) conflict("The unit directory changed. Reload before retrying.");

  const patch = {
    boardGroup: section.key,
    vacancyStatus,
    // Ready availability can be corrected without issuing a new final-walk sign-off.
    ...(ready ? {} : { completionStatus: "NO" }),
    isArchived: false,
    archivedAt: null,
  };
  const { daysVacant, daysUntilMoveIn, overdue, moveInSoon } = computeDerivedFields({ ...current, ...patch });
  const turnUpdate = await db.makeReadyItem.updateMany({
    where: { id: current.id, propertyId: current.propertyId, updatedAt: current.updatedAt, vacancyStatus: previousVacancy },
    data: { ...patch, daysVacant, daysUntilMoveIn, overdue, moveInSoon },
  });
  if (turnUpdate.count !== 1) conflict("The turn changed. Reload before retrying.");
  return { unitId: unit.id, boardGroup: section.key, vacancyStatus, completionStatus: ready ? current.completionStatus : "NO", adjusted: adjusting };
}
