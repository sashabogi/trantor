// Rented machines (#19230). Wire contract of hub/routes/rentals.mjs: the hub owns limits, costs and records.
type Request = <T, P = never>(method: string, path: string, payload?: P) => Promise<T>;

export type Rental = {
  id: string; project: string; card: number; title?: string; by: string; provider: string; gpu: string; priceHour: number;
  startedAt: number; deadline: number; latestEnd: number; endedAt: number | null; why: string;
  /** Somebody asked the service and the machine was gone. False: it stopped giving signs of life. */
  confirmed: boolean;
  running: boolean; cost: number;
  /** Time since the renting computer last spoke, by the hub's clock. Only of a running machine. */
  silentMs?: number;
  lastSign: number;
  stopAsked?: { by: string; at: number };
  /** Nobody saw it go, and this person looked at the service and said that it is off. */
  checked?: { by: string; at: number };
  /** Every such look, also the ones taken back. The last one counts. */
  looks?: { by: string; at: number; off: boolean }[];
  /** Where the service has its page. */
  site?: string;
  /** What price and cost are counted in. Missing means dollars. */
  unit?: MoneyUnit;
  /** A session rented it at the service itself, so Trantor cannot switch it off. */
  bySession?: boolean;
  /** False: the service sets no end of its own, only the machine and our computers do. */
  ownStop?: boolean;
};
export type MoneyUnit = "dollars" | "credits" | "units";
/** #19232: one service where we can rent, with what is left there. Judged by the hub, which has no key. */
export type RentPlace = {
  id: string; name: string; short: string; kind: "machine" | "models"; unit: MoneyUnit; start: boolean; how: string; site: string;
  state: "ready" | "needs money" | "not readable" | "no account";
  accounts: { name: string; amount: number }[]; amount: number | null; ageMs: number | null; /** false: read long ago, or the last try failed */ fresh?: boolean; by: string; byHand: boolean; error: string;
  cheapest: { gpu: string; hour: number } | null; prices: { gpu: string; hour: number }[];
};
export type ProjectRent = { project: string; /** the hub's clock at this answer */ now?: number; limit: { day: number; hour: number; credits?: number } | null; spentDay: number; spentMonth: number;
  credits?: { day: number; month: number }; rentals: Rental[] };
export type Rentals = { projects: ProjectRent[]; /** where this person may set the limit */ canLimit: string[] };

const NOT_THERE = /^GET \/rentals → 404(?:$|:)/, PLACES_NOT_THERE = /^GET \/rentals\/providers → 404(?:$|:)/;

// The silence of an ended machine grows for ever and means nothing; without it an unchanged answer stays equal.
const quiet = ({ silentMs, ...rental }: Rental): Rental => (rental.running ? { ...rental, silentMs } : rental);

export function createRentalsApi(request: Request) {
  return {
    /** Null when this hub does not know rented machines yet. */
    read: () => request<Partial<Rentals> | null>("GET", "/rentals").then((answer): Rentals | null => (Array.isArray(answer?.projects)
      ? { projects: answer.projects.map(row => ({ ...row, rentals: row.rentals.map(quiet) })), canLimit: answer.canLimit ?? [] } : null))
      .catch(error => {
        if (error instanceof Error && NOT_THERE.test(error.message)) return null;
        throw error;
      }),
    /** Null when this hub does not know the services yet. */
    places: () => request<{ providers?: RentPlace[] } | null>("GET", "/rentals/providers").then((answer): RentPlace[] | null => answer?.providers ?? null)
      .catch(error => {
        if (error instanceof Error && PLACES_NOT_THERE.test(error.message)) return null;
        throw error;
      }),
    stop: (project: string, id: string) => request<{ rental: Rental }, { project: string; id: string }>("POST", "/rentals/stop", { project, id }),
    checked: (project: string, id: string, off: boolean) => request<{ rental: Rental }, { project: string; id: string; off: boolean }>("POST", "/rentals/checked", { project, id, off }),
    limit: (project: string, day: number, credits?: number) => request<{ limit: ProjectRent["limit"] }, { project: string; day: number; credits?: number }>("POST", "/rentals/limit", { project, day, ...(credits !== undefined && { credits }) }),
  };
}
