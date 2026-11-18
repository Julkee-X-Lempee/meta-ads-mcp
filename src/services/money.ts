// Meta returns budgets, bids and spend caps of campaigns, ad sets and ad accounts in the
// currency's minor unit ("70000" = 700.00 EUR); insights spend is already in the currency.
// A chat read lifetime_budget 70000 as 70 000 EUR (2026-11-18), so every read tool's output
// gets these fields in the account currency instead, as numbers. (Dice addition.)
import { AdsClient } from "./ads-client.js";

// Meta Marketing API, "Currencies": these have no minor unit (offset 1).
export const NO_MINOR_UNIT = new Set(["CLP", "COP", "CRC", "HUF", "ISK", "IDR", "JPY", "KRW", "PYG", "TWD", "VND"]);

const MONEY_FIELDS = new Set([
  "daily_budget", "lifetime_budget", "budget_remaining", "spend_cap", "bid_amount",
  "amount_spent", "balance", "daily_min_spend_target", "daily_spend_cap",
  "lifetime_min_spend_target", "lifetime_spend_cap",
]);

const currencies = new Map<string, string>();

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

/** Converts the money fields anywhere in value, in place; true if there were any. */
function convert(value: unknown, factor: number): boolean {
  let found = false;
  if (Array.isArray(value)) {
    for (const item of value) found = convert(item, factor) || found;
  } else if (value && typeof value === "object") {
    const row = value as Record<string, unknown>;
    for (const [key, field] of Object.entries(row)) {
      // Meta sends these as digit strings; anything else (already a number, "") is left alone
      if (MONEY_FIELDS.has(key) && typeof field === "string" && /^-?\d+$/.test(field)) {
        row[key] = Number(field) / factor;
        found = true;
      } else {
        found = convert(field, factor) || found;
      }
    }
  }
  return found;
}

// Write tools whose money inputs are given in the account currency, matching what the reads
// show. budget_value (budget schedules) can be a multiplier and stays in minor units.
const MONEY_INPUTS: Record<string, string[]> = {
  create_campaign: ["daily_budget", "lifetime_budget"],
  update_campaign: ["daily_budget", "lifetime_budget"],
  create_adset: ["daily_budget", "lifetime_budget", "bid_amount"],
  update_adset: ["daily_budget", "lifetime_budget", "bid_amount"],
  update_ad_account: ["spend_cap"],
};

/** The tool's arguments with their money inputs turned into Meta's minor units. */
export async function minorUnitArgs(client: AdsClient, tool: string, args: unknown): Promise<unknown> {
  const fields = MONEY_INPUTS[tool];
  if (!fields || !args || typeof args !== "object") return args;
  const present = fields.filter((f) => (args as Record<string, unknown>)[f] !== undefined && (args as Record<string, unknown>)[f] !== "");
  if (!present.length) return args;
  const currency = await accountCurrency(client);
  if (!currency) throw new Error("Could not read the ad account's currency to convert the amounts.");
  const factor = NO_MINOR_UNIT.has(currency) ? 1 : 100;
  const out = { ...(args as Record<string, unknown>) };
  for (const f of present) {
    const amount = Number(String(out[f]).replace(",", "."));
    if (!Number.isFinite(amount)) throw new Error(`${f} must be an amount in ${currency}, e.g. 45.50.`);
    out[f] = String(Math.round(amount * factor));
  }
  return out;
}

/** A read tool's JSON text with its money fields in the account currency and a note saying so. */
export async function readableMoney(client: AdsClient, text: string): Promise<string> {
  if (!/"(daily_budget|lifetime_budget|budget_remaining|spend_cap|bid_amount|amount_spent|balance|daily_min_spend_target|daily_spend_cap|lifetime_min_spend_target|lifetime_spend_cap)"\s*:\s*"/.test(text)) {
    return text;
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return text;
  }
  const currency = await accountCurrency(client).catch(() => null);
  if (!currency) return text;
  if (!convert(data, NO_MINOR_UNIT.has(currency) ? 1 : 100)) return text;
  const note = `Budgets, bids, spend caps, amount_spent and balance are in ${currency} (converted from Meta's minor units).`;
  const out = data && typeof data === "object" && !Array.isArray(data) ? { _money: note, ...(data as object) } : data;
  return JSON.stringify(out, null, 2);
}
