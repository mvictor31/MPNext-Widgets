/** Run: npx tsx --test src/services/kidsPreregisterService.test.ts  (uses a stand-in, never Ministry Platform) */
import test from "node:test";
import assert from "node:assert/strict";
import { KidsPreregisterService, pickGroup, preregisterSchema, startOfTodayInMP, type CampusContacts, type MPClient, type Preregistration } from "./kidsPreregisterService";

process.env.KIDS_PREREG_FROM = "website@example.com";
const contacts = { "35": { name: "Kids Minister", email: "kids@example.com" } };
const groups = [
  "LWB - Infants (9/1/2026 – 8/31/2027)", "LWB - Toddler A (9/1/2025 – 8/31/2026)",
  "LWB - Preschool A (9/1/2023 - 8/31/2024)", "LWB - Kindergarten", "LWB - 1st Grade", "LWB - 2nd Grade",
].map((Group_Name, i) => ({ Group_ID: i + 1, Group_Name }));
const mouse: Preregistration = {
  congregationId: 35,
  parent: { firstName: "Mickey", lastName: "O'Mouse", mobile: "5615550123", email: "mickey@example.com" },
  kids: [
    { firstName: "Morty", lastName: "Mouse", birthdate: "2024-03-02", grade: "PRE" },
    { firstName: "Ferdie", lastName: "Mouse", birthdate: "2019-05-05", grade: "2" },
  ],
};

function fake(opts: { existing?: boolean; failTable?: string; failEmail?: boolean } = {}, to: CampusContacts = contacts) {
  const created: { table: string; record: any }[] = [];
  const emails: any[] = [];
  let id = 100;
  const mp = {
    async getTableRecords({ table, select }: any) {
      if (table === "Contacts") return opts.existing ? [{ Contact_ID: 1 }] : [];
      if (table === "Groups") return groups;
      if (table === "Congregations") return [{ Congregation_Name: "Lake Worth Beach" }];
      return [{ [select]: 7 }];
    },
    async createTableRecords(table: string, [record]: any[], { $select }: any) {
      if (opts.failTable === table) throw new Error("no");
      created.push({ table, record });
      return [{ [$select]: ++id }];
    },
    async updateTableRecords() { return []; },
    async sendMessage(m: any) { if (opts.failEmail) throw new Error("mail"); emails.push(m); return {}; },
  } as unknown as MPClient;
  const count = (t: string) => created.filter((c) => c.table === t).length;
  return { service: new KidsPreregisterService(mp, to), created, emails, count };
}

test("groups: birthdate ranges, including edges, and grades", () => {
  const g = (birthdate: string, grade: any) => pickGroup({ birthdate, grade }, groups)?.Group_Name ?? null;
  assert.match(g("2023-09-01", "PRE")!, /Preschool A/);
  assert.match(g("2024-08-31", "PRE")!, /Preschool A/);
  assert.equal(g("2024-09-01", "PRE"), null);
  assert.match(g("2025-10-10", "PRE")!, /Toddler A/);
  assert.equal(g("2019-05-05", "2"), "LWB - 2nd Grade");
  assert.equal(g("2016-05-05", "5"), null);
  assert.equal(pickGroup({ birthdate: "2019-05-05", grade: "2" }, [...groups, ...groups]), null);
});

test("new family: household, three people, two kids in groups, one email", async () => {
  const f = fake();
  await f.service.register(mouse);
  assert.equal(f.count("Households"), 1);
  assert.equal(f.count("Contacts"), 3);
  assert.equal(f.count("Participants"), 3);
  assert.deepEqual(f.created.filter((c) => c.table === "Group_Participants").map((c) => c.record.Group_ID), [3, 6]);
  assert.equal(f.created.find((c) => c.table === "Contacts")!.record.Mobile_Phone, "561-555-0123");
  assert.equal(f.emails[0].ToAddresses[0].Address, "kids@example.com");
  assert.match(f.emails[0].Subject, /family is coming to Lake Worth Beach/);
  assert.doesNotMatch(f.emails[0].Body, /2024-03-02/);
});

test("existing family: nothing is created, staff are told", async () => {
  const f = fake({ existing: true });
  await f.service.register(mouse);
  assert.equal(f.created.length, 0);
  assert.match(f.emails[0].Body, /finish this one/);
});

test("existing family and email fails: parent sees an error", async () => {
  await assert.rejects(fake({ existing: true, failEmail: true }).service.register(mouse));
});

test("household fails: parent sees an error, no email", async () => {
  const f = fake({ failTable: "Households" });
  await assert.rejects(f.service.register(mouse));
  assert.equal(f.emails.length, 0);
});

test("group step fails: family is kept and staff are told", async () => {
  const f = fake({ failTable: "Group_Participants" });
  await f.service.register(mouse);
  assert.match(f.emails[0].Body, /Morty Mouse could not be fully added/);
});

test("campus that is not switched on is refused", async () => {
  await assert.rejects(fake().service.register({ ...mouse, congregationId: 4 }));
});

test("bad input is refused", () => {
  assert.ok(preregisterSchema.safeParse(mouse).success);
  assert.ok(!preregisterSchema.safeParse({ ...mouse, kids: [] }).success);
  assert.ok(!preregisterSchema.safeParse({ ...mouse, kids: [{ ...mouse.kids[0], birthdate: "2024-02-30" }] }).success);
  assert.ok(!preregisterSchema.safeParse({ ...mouse, parent: { ...mouse.parent, firstName: "<b>x" } }).success);
});

test("start dates are midnight today in church time, never in the future", async () => {
  assert.equal(startOfTodayInMP(new Date("2026-12-28T03:46:00Z")), "2026-12-27T00:00:00");
  assert.equal(startOfTodayInMP(new Date("2026-07-05T12:00:00Z")), "2026-07-05T00:00:00");
  const f = fake();
  await f.service.register(mouse);
  for (const { table, record } of f.created) {
    if (table === "Group_Participants") assert.match(record.Start_Date, /T00:00:00$/);
    if (table === "Participants") assert.match(record.Participant_Start_Date, /T00:00:00$/);
  }
});

test("a campus can have two contacts, and a kid with no matching group is flagged", async () => {
  const two = [{ name: "Kids", email: "kids@example.com" }, { name: "Preschool", email: "preschool@example.com" }];
  const f = fake({}, { "17": two });
  await f.service.register({ ...mouse, congregationId: 17, kids: [{ ...mouse.kids[0], birthdate: "2022-10-01" }] });
  assert.deepEqual(f.emails[0].ToAddresses.map((a: any) => a.Address), two.map((c) => c.email));
  assert.match(f.emails[0].Body, /needs a check-in group/);
});
