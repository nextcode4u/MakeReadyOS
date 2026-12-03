import type { MakeReadyItem, Prisma } from "@prisma/client";
import { computeDerivedFields } from "./board.js";

export const moveInCorrectionStatuses = ["VACANT LEASED NOT READY", "VACANT NOT LEASED NOT READY"] as const;
type VacancyStatus = typeof moveInCorrectionStatuses[number];

function conflict(message: string): never {
  throw Object.assign(new Error(message), { statusCode: 409 });
}

// Run inside the property lifecycle lock. The caller records the audit event in
// the same transaction so neither the directory nor the turn can change alone.
export async function undoMoveIn(db: Prisma.TransactionClient, current: MakeReadyItem, vacancyStatus: VacancyStatus) {
  if (!current.unitId || current.vacancyStatus !== "OCCUPIED") {
    conflict("Only an occupied turn linked to a unit can be corrected this way.");
  }
  const property = await db.property.findUnique({ where: { id: current.propertyId }, select: { isActive: true } });
  const unit = await db.unit.findFirst({ where: { id: current.unitId, propertyId: current.propertyId, isActive: true }, select: { id: true, occupancyStatus: true, updatedAt: true } });
  if (!property?.isActive || unit?.occupancyStatus !== "OCCUPIED") {
    conflict("The property and unit must be active and the directory must still show Occupied. Refresh the unit before retrying.");
  }
  const other = await db.makeReadyItem.findFirst({ where: {
    propertyId: current.propertyId,
    unitId: unit.id,
    id: { not: current.id },
    OR: [{ isArchived: false }, { createdAt: { gte: current.createdAt } }],
  }, select: { id: true } });
  if (other) conflict("Another active or newer turn exists for this unit. Review its history before undoing move-in.");
  const section = await db.boardSection.findFirst({ where: { propertyId: current.propertyId, sectionType: "MAKE_READY", isActive: true }, select: { key: true } });
  if (!section) conflict("A Make Ready section must be configured for this property.");

  const unitUpdate = await db.unit.updateMany({
    where: { id: unit.id, propertyId: current.propertyId, updatedAt: unit.updatedAt, occupancyStatus: "OCCUPIED", isActive: true },
    data: {
      occupancyStatus: vacancyStatus,
      currentResidentName: null,
      currentResidentMoveInDate: null,
      currentResidentLeaseStartDate: null,
      currentResidentLeaseEndDate: null,
    },
  });
  if (unitUpdate.count !== 1) conflict("The unit directory changed. Reload before retrying.");

  const patch = {
    boardGroup: section.key,
    vacancyStatus,
    completionStatus: "NO",
    isArchived: false,
    archivedAt: null,
  };
  const { daysVacant, daysUntilMoveIn, overdue, moveInSoon } = computeDerivedFields({ ...current, ...patch });
  const turnUpdate = await db.makeReadyItem.updateMany({
    where: { id: current.id, propertyId: current.propertyId, updatedAt: current.updatedAt, vacancyStatus: "OCCUPIED" },
    data: { ...patch, daysVacant, daysUntilMoveIn, overdue, moveInSoon },
  });
  if (turnUpdate.count !== 1) conflict("The turn changed. Reload before retrying.");
  return { unitId: unit.id, boardGroup: section.key, vacancyStatus };
}
