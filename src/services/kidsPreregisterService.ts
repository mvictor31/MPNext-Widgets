/**
 * Kids pre-registration: creates a new family in Ministry Platform so they can
 * check in by phone number, and tells the campus kids minister they are coming.
 *
 * Rule for families already in Ministry Platform: a public form never changes or
 * adds to an existing household. The kids minister gets an email and finishes it.
 */
import { MPHelper } from "@/lib/providers/ministry-platform";
import { z } from "zod";

const GRADES = ["PRE", "K", "1", "2", "3", "4", "5"] as const;
type Grade = (typeof GRADES)[number];

const GRADE_GROUP: Record<Exclude<Grade, "PRE">, string> = {
  K: "Kindergarten",
  "1": "1st Grade",
  "2": "2nd Grade",
  "3": "3rd Grade",
  "4": "4th Grade",
  "5": "5th Grade",
};

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((s) => {
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}, "Not a real date");
const name = z.string().trim().min(1).max(50).regex(/^[^<>{}\r\n]+$/);

export const preregisterSchema = z.object({
  congregationId: z.number().int().positive(),
  parent: z.object({
    firstName: name,
    lastName: name,
    mobile: z.string().regex(/^\d{10}$/),
    email: z.email().max(254),
  }),
  kids: z.array(z.object({
    firstName: name,
    lastName: name,
    birthdate: isoDate,
    grade: z.enum(GRADES),
  })).min(1).max(8),
  website: z.string().max(200).optional(),
  recaptchaToken: z.string().max(4000).optional(),
});
export type Preregistration = z.infer<typeof preregisterSchema>;
type Kid = Preregistration["kids"][number];

export interface KidsGroup { Group_ID: number; Group_Name: string }

/** The part of MPHelper used here, so tests can pass a stand-in. */
export type MPClient = Pick<
  MPHelper, "getTableRecords" | "createTableRecords" | "updateTableRecords" | "sendMessage"
>;

export interface CampusContact { name: string; email: string }
/** Who to email, by Congregation_ID: one person or a list. Kept in an env var because this repo is public. */
export type CampusContacts = Record<string, CampusContact | CampusContact[]>;

export function loadCampusContacts(): CampusContacts {
  return JSON.parse(process.env.KIDS_PREREG_CONTACTS || "{}");
}

const usDateToIso = (s: string) => {
  const [m, d, y] = s.split("/");
  return `${y}-${m.padStart(2, "0")}-${d.padStart(2, "0")}`;
};

/**
 * Finds a kid's check-in group from the group names, which is the only place
 * Ministry Platform holds the birthdate range, for example
 * "LWB - Preschool A (9/1/2023 - 8/31/2024)" or "LWB - 2nd Grade".
 * Returns null unless exactly one group fits.
 */
export function pickGroup(kid: Pick<Kid, "birthdate" | "grade">, groups: KidsGroup[]): KidsGroup | null {
  const fits = groups.filter(({ Group_Name }) => {
    if (kid.grade !== "PRE") {
      return Group_Name.trim().toLowerCase().endsWith(`- ${GRADE_GROUP[kid.grade]}`.toLowerCase());
    }
    const range = Group_Name.match(/\((\d{1,2}\/\d{1,2}\/\d{4})\s*[-–—]\s*(\d{1,2}\/\d{1,2}\/\d{4})\)/);
    return Boolean(range)
      && kid.birthdate >= usDateToIso(range![1])
      && kid.birthdate <= usDateToIso(range![2]);
  });
  return fits.length === 1 ? fits[0] : null;
}

/**
 * Midnight today in church time. Ministry Platform reads dates as Eastern time,
 * so a UTC "now" lands hours ahead and the kid is not a current group member until then.
 */
export function startOfTodayInMP(now = new Date()): string {
  return `${now.toLocaleDateString("en-CA", { timeZone: "America/New_York" })}T00:00:00`;
}

const quote = (s: string) => `'${s.replace(/'/g, "''")}'`;
const html = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const mpPhone = (d: string) => `${d.slice(0, 3)}-${d.slice(3, 6)}-${d.slice(6)}`;

export class KidsPreregisterService {
  constructor(private mp: MPClient = new MPHelper(), private contacts = loadCampusContacts()) {}

  isCampusLive(congregationId: number): boolean {
    return this.contactsFor(congregationId).length > 0;
  }

  private contactsFor(congregationId: number): CampusContact[] {
    return [this.contacts[String(congregationId)] ?? []].flat();
  }

  /** For the email only, so a failed lookup never stops a family from being saved. */
  private async campusName(congregationId: number): Promise<string> {
    try {
      const rows = await this.mp.getTableRecords<{ Congregation_Name: string }>({
        table: "Congregations", select: "Congregation_Name", filter: `Congregation_ID = ${congregationId}`, top: 1,
      });
      return rows[0]?.Congregation_Name || `campus ${congregationId}`;
    } catch {
      return `campus ${congregationId}`;
    }
  }

  /** Resolves when the family is created or handed to staff; throws if nothing was saved. */
  async register(p: Preregistration): Promise<void> {
    if (!this.isCampusLive(p.congregationId)) throw new Error("Campus is not switched on");

    if (await this.isAlreadyInMP(p)) {
      // Staff finish this one, so it only counts as received if the email goes out
      await this.notify(p, "existing", []);
      return;
    }

    const lookups = await this.loadLookups(p.congregationId);
    const householdId = await this.create("Households", "Household_ID", {
      Household_Name: p.parent.lastName,
      Congregation_ID: p.congregationId,
    });

    // From here on the family exists, so problems go to staff, not back to the parent
    const problems: string[] = [];
    try {
      await this.addPerson(householdId, p.parent, lookups.headId, lookups.guestTypeId, {
        Mobile_Phone: mpPhone(p.parent.mobile),
        Email_Address: p.parent.email,
      });
    } catch (e) {
      console.error("Kids pre-registration: parent failed", e);
      problems.push(`${p.parent.firstName} ${p.parent.lastName} (parent) could not be added.`);
    }
    for (const kid of p.kids) {
      const label = `${kid.firstName} ${kid.lastName}`;
      try {
        const participantId = await this.addPerson(householdId, kid, lookups.childId, lookups.guestTypeId, {
          Date_of_Birth: kid.birthdate,
        });
        const group = pickGroup(kid, lookups.groups);
        if (!group) {
          problems.push(`${label} needs a check-in group. No single group matched.`);
          continue;
        }
        await this.create("Group_Participants", "Group_Participant_ID", {
          Group_ID: group.Group_ID,
          Participant_ID: participantId,
          Group_Role_ID: lookups.memberRoleId,
          Start_Date: startOfTodayInMP(),
        });
      } catch (e) {
        console.error("Kids pre-registration: kid failed", e);
        problems.push(`${label} could not be fully added.`);
      }
    }
    try {
      await this.notify(p, "new", problems);
    } catch (e) {
      console.error(`Kids pre-registration: household ${householdId} saved but email failed`, e);
    }
  }

  private async isAlreadyInMP(p: Preregistration): Promise<boolean> {
    const phone = quote(mpPhone(p.parent.mobile));
    const rows = await this.mp.getTableRecords<{ Contact_ID: number }>({
      table: "Contacts",
      select: "Contact_ID",
      filter: `Mobile_Phone = ${phone} OR Household_ID_Table.Home_Phone = ${phone} OR Email_Address = ${quote(p.parent.email)}`,
      top: 1,
    });
    return rows.length > 0;
  }

  private async loadLookups(congregationId: number) {
    const id = async (table: string, idColumn: string, column: string, value: string) => {
      const rows = await this.mp.getTableRecords<Record<string, number>>({
        table, select: idColumn, filter: `${column} = ${quote(value)}`, top: 1,
      });
      if (!rows.length) throw new Error(`${table} has no "${value}"`);
      return rows[0][idColumn];
    };
    const [headId, childId, guestTypeId, memberRoleId, groups] = await Promise.all([
      id("Household_Positions", "Household_Position_ID", "Household_Position", "Head of Household"),
      id("Household_Positions", "Household_Position_ID", "Household_Position", "Minor Child"),
      id("Participant_Types", "Participant_Type_ID", "Participant_Type", "Guest"),
      id("Group_Roles", "Group_Role_ID", "Role_Title", "Group Member"),
      this.mp.getTableRecords<KidsGroup>({
        table: "Groups",
        select: "Group_ID,Group_Name",
        filter: `Groups.Congregation_ID = ${congregationId}`
          + " AND Group_Type_ID_Table.Group_Type = 'Age or Grade Group'"
          + " AND Ministry_ID_Table.Ministry_Name = 'Kids'"
          + " AND (Groups.End_Date IS NULL OR Groups.End_Date > GETDATE())",
      }),
    ]);
    return { headId, childId, guestTypeId, memberRoleId, groups };
  }

  private async create(table: string, idColumn: string, record: Record<string, unknown>): Promise<number> {
    const [row] = await this.mp.createTableRecords<Record<string, unknown>>(table, [record], { $select: idColumn });
    const id = row?.[idColumn];
    if (typeof id !== "number") throw new Error(`${table}: no ${idColumn} came back`);
    return id;
  }

  /** Creates a contact with a participant record and returns the Participant_ID. */
  private async addPerson(
    householdId: number,
    person: { firstName: string; lastName: string },
    positionId: number,
    participantTypeId: number,
    extra: Record<string, unknown>,
  ): Promise<number> {
    const contactId = await this.create("Contacts", "Contact_ID", {
      Company: false,
      First_Name: person.firstName,
      Nickname: person.firstName,
      Last_Name: person.lastName,
      Display_Name: `${person.lastName}, ${person.firstName}`,
      Household_ID: householdId,
      Household_Position_ID: positionId,
      ...extra,
    });
    const participantId = await this.create("Participants", "Participant_ID", {
      Contact_ID: contactId,
      Participant_Type_ID: participantTypeId,
      Participant_Start_Date: startOfTodayInMP(),
    });
    await this.mp.updateTableRecords("Contacts", [{
      Contact_ID: contactId,
      Participant_Record: participantId,
    }]);
    return participantId;
  }

  private async notify(p: Preregistration, kind: "new" | "existing", problems: string[]) {
    const campus = await this.campusName(p.congregationId);
    const from = process.env.KIDS_PREREG_FROM;
    if (!from) throw new Error("KIDS_PREREG_FROM is not set");
    const gradeLabel = (g: Grade) => (g === "PRE" ? "not in kindergarten yet" : GRADE_GROUP[g]);
    const kids = p.kids.map((k) =>
      // Birthdays are only included when staff have to enter them by hand
      `<li>${html(`${k.firstName} ${k.lastName}, ${gradeLabel(k.grade)}${kind === "existing" || problems.length ? `, born ${k.birthdate}` : ""}`)}</li>`);
    const status = kind === "existing"
      ? "<p><strong>Please finish this one in Ministry Platform.</strong> This phone number or email is already in Ministry Platform, so nothing was changed. Check that each kid is in the household and in the right check-in group.</p>"
      : problems.length
        ? `<p><strong>Please finish this one in Ministry Platform.</strong></p><ul>${problems.map((x) => `<li>${html(x)}</li>`).join("")}</ul>`
        : "<p>The family is in Ministry Platform and can check in with their phone number.</p>";
    await this.mp.sendMessage({
      FromAddress: { DisplayName: "Family Church Website", Address: from },
      ToAddresses: this.contactsFor(p.congregationId).map((c) => ({ DisplayName: c.name, Address: c.email })),
      Subject: `A pre-registered family is coming to ${campus}`,
      Body: `<p>${html(`${p.parent.firstName} ${p.parent.lastName}`)} pre-registered on the website and plans to visit ${html(campus)} on a Sunday.</p>`
        + `<p>Phone: ${mpPhone(p.parent.mobile)}<br>Email: ${html(p.parent.email)}</p><ul>${kids.join("")}</ul>${status}`,
    });
  }
}
