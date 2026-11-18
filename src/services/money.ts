// Meta returns budgets, bids and spend caps of campaigns, ad sets and ad accounts in the
// currency's minor unit ("70000" = 700.00 EUR); insights spend is already in the currency.
// A chat read lifetime_budget 70000 as 70 000 EUR (2026-11-18), so every read tool's output
// gets these fields in the account currency instead, as numbers. (Dice addition.)
import { AdsClient } from "./ads-client.js";

// Meta Marketing API, "Currencies": these have no minor unit (offset 1).
export const NO_MINOR_UNIT = new Set(["CLP", "COP", "CRC", "HUF", "ISK", "IDR", "JPY", "KRW", "PYG", "TWD", "VND"]);

const MONEY_FIELDS = [
  "daily_budget", "lifetime_budget", "budget_remaining", "spend_cap", "bid_amount",
  "amount_spent", "balance", "daily_min_spend_target", "daily_spend_cap",
  "lifetime_min_spend_target", "lifetime_spend_cap", "min_daily_budget", "min_campaign_group_spend_cap",
];
const MONEY_FIELD_SET = new Set(MONEY_FIELDS);
const HAS_MONEY_FIELD = new RegExp(`"(${MONEY_FIELDS.join("|")})"\\s*:\\s*"?-?\\d`);

const currencies = new Map<string, string>();

function factorFor(currency: string): number {
  return NO_MINOR_UNIT.has(currency) ? 1 : 100;
}

async function accountCurrency(client: AdsClient): Promise<string | null> {
  let id: string;
  try {
    id = client.accountId;
  } catch {
    return null;
  }
  if (!currencies.has(id)) {
    const { data } = await client.get(`/act_${id}`, { fields: "currency" });
    const currency = String((data as Record<string, any>)?.currency || "");
    if (!currency) return null;
    currencies.set(id, currency);
  }
  return currencies.get(id)!;
}

/** Converts the money fields anywhere in value, in place; true if there were any. A row with its
 * own currency (an ad account in a list of accounts) is converted in that currency. */
function convert(value: unknown, factor: number): boolean {
  let found = false;
  if (Array.isArray(value)) {
    for (const item of value) found = convert(item, factor) || found;
  } else if (value && typeof value === "object") {
    const row = value as Record<string, unknown>;
    if (typeof row.currency === "string" && row.currency) factor = factorFor(row.currency);
    for (const [key, field] of Object.entries(row)) {
      // Meta sends most of these as digit strings, bid_amount and min_daily_budget as integers
      const raw = typeof field === "string" && /^-?\d+$/.test(field) ? Number(field)
        : typeof field === "number" && Number.isInteger(field) ? field : null;
      if (MONEY_FIELD_SET.has(key) && raw !== null) {
        row[key] = raw / factor;
        found = true;
      } else {
        found = convert(field, factor) || found;
      }
    }
  }
  return found;
}

// Write tools whose money inputs are given in the account currency, matching what the reads
// show. budget_value (budget schedules) can be a multiplier and stays in minor units; an ad
// account's spend_cap is written in the currency already (Meta: "basic unit of the currency").
const MONEY_INPUTS: Record<string, string[]> = {
  create_campaign: ["daily_budget", "lifetime_budget"],
  update_campaign: ["daily_budget", "lifetime_budget"],
  create_adset: ["daily_budget", "lifetime_budget"],
  update_adset: ["daily_budget", "lifetime_budget", "bid_amount"],
};

/** An amount like "45.50", "45,50" or "1000"; "1,000" or "1 000,50" is refused, not guessed. */
function parseAmount(value: unknown): number {
  const text = String(value).trim();
  if (/^-?\d+(\.\d+)?$/.test(text)) return Number(text);
  if (/^-?\d+,\d{1,2}$/.test(text)) return Number(text.replace(",", "."));
  return NaN;
}

/** The tool's arguments with their money inputs turned into Meta's minor units. */
export async function minorUnitArgs(client: AdsClient, tool: string, args: unknown): Promise<unknown> {
  const fields = MONEY_INPUTS[tool];
  if (!fields || !args || typeof args !== "object") return args;
  const present = fields.filter((f) => (args as Record<string, unknown>)[f] !== undefined && (args as Record<string, unknown>)[f] !== "");
  if (!present.length) return args;
  const currency = await accountCurrency(client);
  if (!currency) throw new Error("Could not read the ad account's currency to convert the amounts.");
  const out = { ...(args as Record<string, unknown>) };
  for (const f of present) {
    const amount = parseAmount(out[f]);
    if (!Number.isFinite(amount)) throw new Error(`${f} must be a plain amount in ${currency}, e.g. 45.50 (no thousands separators).`);
    out[f] = String(Math.round(amount * factorFor(currency)));
  }
  return out;
}

/** JSON text with its money fields in the account currency and a note saying so. If the currency
 * can't be read, the amounts stay as they are and the note says they are minor units. */
export async function readableMoney(client: AdsClient, text: string): Promise<string> {
  if (!HAS_MONEY_FIELD.test(text)) return text;
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return text;
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return text;
  const currency = await accountCurrency(client).catch(() => null);
  if (!currency) {
    const note = "Budgets, bids, spend caps, amount_spent and balance are in Meta's minor units (cents: 70000 = 700.00).";
    return JSON.stringify({ _money: note, ...(data as object) }, null, 2);
  }
  if (!convert(data, factorFor(currency))) return text;
  const note = `Budgets, bids, spend caps, amount_spent and balance are in the account currency (${currency}), converted from Meta's minor units.`;
  return JSON.stringify({ _money: note, ...(data as object) }, null, 2);
}
