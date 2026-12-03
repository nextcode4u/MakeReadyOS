import assert from "node:assert/strict";
import { test } from "node:test";
import type { MakeReadyItem, Prisma } from "@prisma/client";
import { canAdjustRestoredAvailability, undoMoveIn } from "./undoMoveIn.js";

const archivedAt = new Date("2026-12-03T15:45:44Z");
const turn = {
  id: "turn-020", propertyId: "ta", unitId: "unit-020", unitNumber: "020",
  vacancyStatus: "OCCUPIED", completionStatus: "YES", makeReadyStatus: "DONE",
  isArchived: true, boardGroup: "ARCHIVE", archivedAt,
  createdAt: new Date("2026-11-22T00:00:00Z"), updatedAt: archivedAt,
  applicant: "Incoming applicant", outgoingResidentName: "Previous resident",
  workNotes: "Preparation work", finalWalkReportDraft: { payload: { version: 3 } },
} as unknown as MakeReadyItem;

function fixture({ competingTurn = false, directoryStatus = "OCCUPIED", section = true, updatedUnitCount = 1, priorCorrection = null as Prisma.JsonValue } = {}) {
  const unitWrites: Prisma.UnitUpdateManyArgs[] = [];
  const turnWrites: Prisma.MakeReadyItemUpdateManyArgs[] = [];
  const db = {
    property: { findUnique: async () => ({ isActive: true }) },
    unit: {
      findFirst: async () => ({ id: turn.unitId, occupancyStatus: directoryStatus, updatedAt: archivedAt }),
      updateMany: async (args: Prisma.UnitUpdateManyArgs) => { unitWrites.push(args); return { count: updatedUnitCount }; },
    },
    boardSection: { findFirst: async ({ where }: Prisma.BoardSectionFindFirstArgs) => section ? { key: where?.sectionType === "READY" ? "TA_READY" : "TA_MAKE_READY" } : null },
    auditLog: { findFirst: async () => priorCorrection ? { metadata: priorCorrection } : null },
    makeReadyItem: {
      findFirst: async ({ where }: Prisma.MakeReadyItemFindFirstArgs) => {
        assert.equal(where?.propertyId, turn.propertyId);
        assert.equal(where?.unitId, turn.unitId);
        assert.deepEqual(where?.OR, [{ isArchived: false }, { createdAt: { gte: turn.createdAt } }]);
        return competingTurn ? { id: "other" } : null;
      },
      updateMany: async (args: Prisma.MakeReadyItemUpdateManyArgs) => { turnWrites.push(args); return { count: 1 }; },
    },
  } as unknown as Prisma.TransactionClient;
  return { db, unitWrites, turnWrites };
}

test("undo move-in reopens the original turn without overwriting inspection or preparation records", async () => {
  const { db, unitWrites, turnWrites } = fixture();
  const result = await undoMoveIn(db, turn, "VACANT LEASED NOT READY");
  assert.deepEqual(result, { unitId: turn.unitId, boardGroup: "TA_MAKE_READY", vacancyStatus: "VACANT LEASED NOT READY", completionStatus: "NO", adjusted: false });
  assert.deepEqual(unitWrites[0]?.data, {
    occupancyStatus: "VACANT LEASED NOT READY", currentResidentName: null, currentResidentMoveInDate: null,
    currentResidentLeaseStartDate: null, currentResidentLeaseEndDate: null,
  });
  const data = turnWrites[0]?.data;
  assert.equal(turnWrites[0]?.where?.id, turn.id);
  assert.equal(data?.vacancyStatus, "VACANT LEASED NOT READY");
  assert.equal(data?.completionStatus, "NO");
  assert.equal(data?.isArchived, false);
  assert.equal(data?.archivedAt, null);
  for (const field of ["finalWalkReportDraft", "makeReadyStatus", "workNotes", "applicant", "outgoingResidentName", "workAssignmentBlocks"]) {
    assert.equal(Object.hasOwn(data ?? {}, field), false, `${field} must be preserved`);
  }
});

test("undo move-in refuses an active or newer sibling and a stale unit directory without changing the turn", async () => {
  for (const [options, message] of [
    [{ competingTurn: true }, /Another active or newer turn/],
    [{ directoryStatus: "NTV LEASED" }, /still show Occupied/],
    [{ section: false }, /Make Ready section/],
    [{ updatedUnitCount: 0 }, /unit directory changed/],
  ] as const) {
    const { db, turnWrites } = fixture(options);
    await assert.rejects(undoMoveIn(db, turn, "VACANT NOT LEASED NOT READY"), message);
    assert.deepEqual(turnWrites, []);
  }
});

test("undo move-in also repairs a still-occupied turn that was previously restored", async () => {
  const { db, turnWrites } = fixture();
  await undoMoveIn(db, { ...turn, isArchived: false, archivedAt: null }, "VACANT NOT LEASED NOT READY");
  assert.equal(turnWrites[0]?.data.vacancyStatus, "VACANT NOT LEASED NOT READY");
});

test("both ready choices restore Ready Units without creating an inspection sign-off", async () => {
  for (const status of ["VACANT LEASED READY", "VACANT NOT LEASED READY"] as const) {
    const { db, unitWrites, turnWrites } = fixture();
    const result = await undoMoveIn(db, { ...turn, completionStatus: "NO" }, status);
    assert.equal(result.boardGroup, "TA_READY");
    assert.equal(result.completionStatus, "NO");
    assert.equal(unitWrites[0]?.data.occupancyStatus, status);
    assert.equal(turnWrites[0]?.data.vacancyStatus, status);
    assert.equal(Object.hasOwn(turnWrites[0]?.data ?? {}, "completionStatus"), false);
    assert.equal(Object.hasOwn(turnWrites[0]?.data ?? {}, "finalWalkReportDraft"), false);
  }
});

test("a prior undo can be adjusted without signing off or clearing resident details again", async () => {
  const current = { ...turn, isArchived: false, boardGroup: "TA_MAKE_READY", vacancyStatus: "VACANT LEASED NOT READY", completionStatus: "NO" };
  const { db, unitWrites, turnWrites } = fixture({
    directoryStatus: current.vacancyStatus,
    priorCorrection: { unitId: turn.unitId, boardGroup: current.boardGroup, vacancyStatus: current.vacancyStatus },
  });
  assert.equal(await canAdjustRestoredAvailability(db, current), true);
  assert.equal(await canAdjustRestoredAvailability(db, { ...current, completionStatus: "YES" }), false);
  assert.equal((await undoMoveIn(db, current, "VACANT LEASED READY")).adjusted, true);
  assert.deepEqual(unitWrites[0]?.data, { occupancyStatus: "VACANT LEASED READY" });
  assert.equal(turnWrites[0]?.data.boardGroup, "TA_READY");
  assert.equal(Object.hasOwn(turnWrites[0]?.data ?? {}, "completionStatus"), false);
  const ordinaryTurn = fixture({ directoryStatus: current.vacancyStatus });
  await assert.rejects(undoMoveIn(ordinaryTurn.db, current, "VACANT LEASED READY"), /unchanged availability correction/);
  assert.deepEqual(ordinaryTurn.unitWrites, []);
});
