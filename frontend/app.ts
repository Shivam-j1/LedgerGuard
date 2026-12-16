export {};

type Account = { id: number; ownerName: string; currency: string; balance: number };
type Entry = { accountId: number; type: string; amount: number; balanceAfter: number; referenceId: string };
type Request = { sourceAccountId: number; destinationAccountId: number; amount: number; description: string };
type Result = Request & { referenceId: string; currency: string; sourceBalance: number; destinationBalance: number };
type Attempt = { key: string; request: Request };

class ApiError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

const live = new URLSearchParams(location.search).get("mode") === "api"
  && ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname);
const money = new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR" });
const select = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const amount = select<HTMLInputElement>("amount");
const send = select<HTMLButtonElement>("send");
const seed = select<HTMLButtonElement>("seed");
const retry = select<HTMLButtonElement>("retry");
const status = select<HTMLParagraphElement>("status");

const demo: [Account, Account] = [
  { id: 1, ownerName: "Asha", currency: "INR", balance: 1000 },
  { id: 2, ownerName: "Rohan", currency: "INR", balance: 200 }
];
let accounts: [Account, Account] | undefined = live ? undefined : demo;
let draft: { source?: Account; destination?: Account; funded: boolean } = { funded: false };
let entries: Entry[] = [];
const mem = new Map<string, { fingerprint: string; result: Result }>();
let attempt: Attempt | undefined;
let pending = false;
let completed = false;
let busy = false;

const id = () => crypto.randomUUID();
const depositKey = id();

function say(message: string, error = false) {
  status.textContent = message;
  status.dataset.error = String(error);
}

async function api<T>(path: string, data?: unknown, key?: string): Promise<T> {
  const headers = new Headers();
  if (data !== undefined) headers.set("Content-Type", "application/json");
  if (key) headers.set("Idempotency-Key", key);
  const response = await fetch("/api/v1" + path, {
    method: data === undefined ? "GET" : "POST",
    headers,
    body: data === undefined ? undefined : JSON.stringify(data),
    signal: AbortSignal.timeout(10000)
  });
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new ApiError(response.status, body?.message ?? "Request failed");
  if (body === null) throw new Error("No JSON response from LedgerGuard");
  return body as T;
}

function sandboxTransfer(key: string, payload: Request): Result {
  const fingerprint = JSON.stringify(payload);
  const prior = mem.get(key);
  if (prior) {
    if (prior.fingerprint !== fingerprint) throw new ApiError(409, "The key already has a different request.");
    return prior.result;
  }
  const [source, destination] = demo;
  const cents = Math.round(payload.amount * 100);
  const sourceCents = Math.round(source.balance * 100);
  if (cents > sourceCents) throw new ApiError(422, "Insufficient funds.");
  source.balance = (sourceCents - cents) / 100;
  destination.balance = (Math.round(destination.balance * 100) + cents) / 100;
  const referenceId = id();
  const result = { ...payload, referenceId, currency: "INR", sourceBalance: source.balance, destinationBalance: destination.balance };
  entries.unshift(
    { accountId: source.id, type: "TRANSFER_OUT", amount: payload.amount, balanceAfter: source.balance, referenceId },
    { accountId: destination.id, type: "TRANSFER_IN", amount: payload.amount, balanceAfter: destination.balance, referenceId }
  );
  mem.set(key, { fingerprint, result });
  return result;
}

function render() {
  const container = select("accounts");
  container.replaceChildren();
  for (const [i, name] of ["Asha", "Rohan"].entries()) {
    const account = accounts?.[i];
    const card = document.createElement("div");
    card.className = "account";
    const label = document.createElement("span");
    label.textContent = account?.ownerName ?? name;
    const value = document.createElement("span");
    value.className = "balance";
    value.textContent = account ? money.format(account.balance) : "—";
    card.append(label, value);
    container.append(card);
  }

  const tbody = select("entries");
  tbody.replaceChildren();
  if (entries.length === 0) {
    const row = document.createElement("tr");
    const cell = document.createElement("td");
    cell.colSpan = 5;
    cell.textContent = "No entries yet.";
    row.append(cell);
    tbody.append(row);
  }
  for (const e of entries) {
    const row = document.createElement("tr");
    const values = [
      accounts?.find(a => a.id === e.accountId)?.ownerName ?? String(e.accountId),
      e.type, money.format(e.amount), money.format(e.balanceAfter), e.referenceId
    ];
    for (const value of values) {
      const cell = document.createElement("td");
      cell.textContent = value;
      row.append(cell);
    }
    tbody.append(row);
  }
  send.disabled = busy || pending || !accounts;
  amount.disabled = busy || pending;
  retry.disabled = busy || !attempt;
  seed.hidden = !live || Boolean(accounts);
  seed.disabled = busy;
  select("key").textContent = attempt?.key ?? "—";
}

async function refresh(source: number, destination: number) {
  const [a, b, ah, bh] = await Promise.all([
    api<Account>("/accounts/" + source), api<Account>("/accounts/" + destination),
    api<{ content: Entry[] }>("/accounts/" + source + "/transactions?page=0&size=20"),
    api<{ content: Entry[] }>("/accounts/" + destination + "/transactions?page=0&size=20")
  ]);
  accounts = [a, b];
  entries = [...ah.content, ...bh.content];
}

async function setup() {
  busy = true;
  render();
  say("Connecting to the local LedgerGuard API…");
  try {
    draft.source ??= await api<Account>("/accounts", { ownerName: "Asha", currency: "INR" });
    draft.destination ??= await api<Account>("/accounts", { ownerName: "Rohan", currency: "INR" });
    if (!draft.funded) {
      await api("/accounts/" + draft.source.id + "/deposits", { amount: 1000, description: "Demo opening balance" }, depositKey);
      draft.funded = true;
    }
    await refresh(draft.source.id, draft.destination.id);
    say("Demo accounts are ready. Send a transfer.");
  } catch (e) {
    const detail = e instanceof ApiError ? " (" + e.status + ": " + e.message + ")" : "";
    say("Setup failed" + detail + ". Check Spring Boot and MySQL, then try again.", true);
  } finally {
    busy = false;
    render();
  }
}

async function transfer(current: Attempt, isRetry: boolean) {
  const knownComplete = isRetry && completed;
  busy = true;
  render();
  say(isRetry ? "Replaying the same request…" : "Sending transfer…");
  try {
    const result = live
      ? await api<Result>("/transfers", current.request, current.key)
      : sandboxTransfer(current.key, current.request);
    completed = true;
    pending = false;
    const outcome = knownComplete
      ? "Original result replayed. No second transfer."
      : isRetry ? "Transfer confirmed with the same request key." : "Transfer complete. Retry to see the same result.";
    const receipt = " Reference: " + result.referenceId;
    if (live) {
      try {
        await refresh(result.sourceAccountId, result.destinationAccountId);
      } catch {
        say(outcome + receipt + " Could not refresh the ledger; retry this request to refresh safely.", true);
        return;
      }
    }
    say(outcome + receipt);
  } catch (e) {
    const clearRejection = e instanceof ApiError && [400, 404, 422].includes(e.status);
    pending = !knownComplete && !clearRejection;
    say(clearRejection
      ? e.message + " (" + e.status + ")"
      : "Outcome not confirmed. Retry the exact request; don’t start a new transfer.", true);
  } finally {
    busy = false;
    render();
  }
}

select("mode").textContent = live ? "Local API" : "Browser simulation";
select("modeDetail").textContent = live ? "Uses your local Spring Boot and MySQL." : "Runs in this tab only. No server or real payment is involved.";
seed.addEventListener("click", () => { if (!busy && live) void setup(); });
select<HTMLFormElement>("transfer").addEventListener("submit", e => {
  e.preventDefault();
  if (busy || pending || !accounts || !amount.checkValidity()) return;
  const [source, destination] = accounts;
  attempt = { key: id(), request: { sourceAccountId: source.id, destinationAccountId: destination.id,
    amount: amount.valueAsNumber, description: "Transfer Lab demo" } };
  completed = false;
  void transfer(attempt, false);
});
retry.addEventListener("click", () => { if (!busy && attempt) void transfer(attempt, true); });
render();
say(live ? "Set up fictional accounts to start the local demo." : "Try ₹800, then click Retry exact request.");
