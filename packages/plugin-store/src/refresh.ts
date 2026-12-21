import type { KeyObject } from "node:crypto";
import semver from "semver";
import type { CatalogEntry, MarketplaceIndex, SignedDocument } from "@jai/plugin-api/marketplace";
import { metadataPath } from "@jai/plugin-api/marketplace-paths";
import { InstalledLedger, type MarketplacePollState } from "./ledger.ts";
import { sameIdentity } from "./pack.ts";
import { assertNotRevoked, type TrustState } from "./trust.ts";

const HOUR = 3_600_000;
const REVOCATION_INTERVAL = 3 * HOUR;
const INDEX_INTERVAL = 24 * HOUR;
const BADGE_DELAY = 12 * HOUR;
const METADATA_LIMIT = 4 * 1024 * 1024;

export interface MarketplaceUpdate {
  kind: "plugin" | "pack";
  lineage: string;
  entry: CatalogEntry;
  firstObserved: number;
  badge: boolean;
  identityChanged: boolean;
}
export interface RefreshResult {
  index: MarketplaceIndex | null;
  updates: MarketplaceUpdate[];
  indexError?: string;
}
export interface RefreshOptions {
  origin: URL;
  root: KeyObject;
  fetch: typeof fetch;
  now: () => number;
  /**
   * Hold host admission while accepting newer trust and deactivating revoked lineages.
   * The host owns serializing this with lifecycle commit/activation. Release only on proven reconciliation.
   */
  underAdmissionBarrier: <T>(operation: () => Promise<T>) => Promise<T>;
  reconcileTrust: (state: TrustState) => Promise<void>;
}

async function fetchBytes(options: RefreshOptions, path: string, limit: number): Promise<Buffer> {
  const url = new URL(path, options.origin);
  if (
    url.origin !== options.origin.origin ||
    url.username ||
    url.password ||
    (url.protocol !== "https:" &&
      !(url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname)))
  )
    throw new Error("Invalid Marketplace origin");
  const response = await options.fetch(url, {
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  if (
    !response.ok ||
    response.redirected ||
    !response.body ||
    (response.url && new URL(response.url).origin !== url.origin)
  )
    throw new Error("Marketplace metadata download failed");
  const reader = response.body.getReader();
  let size = 0;
  const chunks: Buffer[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) throw new Error("Marketplace metadata exceeds size limit");
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks, size);
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
}

async function fetchSigned(
  options: RefreshOptions,
  name: "delegation" | "index" | "revocations",
): Promise<SignedDocument> {
  const [bytes, signature] = await Promise.all([
    fetchBytes(options, metadataPath(name, "json"), METADATA_LIMIT),
    fetchBytes(options, metadataPath(name, "sig"), 64),
  ]);
  if (signature.length !== 64) throw new Error("Invalid detached metadata signature");
  return { bytes, signature };
}

function due(last: number | null, now: number, interval: number) {
  return last === null || now < last || now - last >= interval;
}

function updateKey(lineage: string, entry: CatalogEntry) {
  return lineage + ":" + entry.id + "@" + entry.version + ":" + entry.sha256;
}

function observeUpdates(
  ledger: InstalledLedger,
  index: Pick<MarketplaceIndex, "entries">,
  poll: MarketplacePollState,
  now: number,
) {
  const updates: MarketplaceUpdate[] = [];
  const observed: Record<string, number> = {};
  const trust = ledger.trust();
  const state = ledger.read();
  const installedEntries = [
    ...state.lineages
      .filter((item) => item.current?.entry && item.identity && item.status !== "revoked")
      .map((item) => ({
        kind: "plugin" as const,
        lineage: item.lineage,
        id: item.id,
        version: item.current!.version,
        identity: item.identity!,
      })),
    ...state.packs
      .filter((item) => item.entry && item.status !== "withdrawn")
      .map((item) => ({
        kind: "pack" as const,
        lineage: item.key,
        id: item.pack.id,
        version: item.pack.version,
        identity: item.entry!.identity,
      })),
  ];
  for (const installed of installedEntries) {
    const candidates = index.entries
      .filter((entry) => {
        if (
          entry.kind !== installed.kind ||
          entry.id !== installed.id ||
          !semver.gt(entry.version, installed.version)
        )
          return false;
        try {
          assertNotRevoked(trust, entry);
          return true;
        } catch {
          return false;
        }
      })
      .sort((a, b) => semver.rcompare(a.version, b.version));
    const entry = candidates[0];
    if (!entry) continue;
    const key = updateKey(installed.lineage, entry);
    const firstObserved = Math.min(poll.observed[key] ?? now, now);
    observed[key] = firstObserved;
    updates.push({
      kind: installed.kind,
      lineage: installed.lineage,
      entry,
      firstObserved,
      badge: now - firstObserved >= BADGE_DELAY,
      identityChanged: !sameIdentity(installed.identity, entry.identity),
    });
  }
  return { updates, observed };
}

/** A refresh can announce updates; it never downloads or activates plugin code. */
export class MarketplaceRefresh {
  private readonly ledger: InstalledLedger;
  private readonly options: RefreshOptions;
  private running = false;
  private index: MarketplaceIndex | null = null;
  private updates: MarketplaceUpdate[] = [];
  private proof: {
    delegation: SignedDocument;
    index: SignedDocument;
    revocations: SignedDocument;
  } | null = null;

  constructor(ledger: InstalledLedger, options: RefreshOptions) {
    this.ledger = ledger;
    this.options = options;
  }

  updatesFor(entries: CatalogEntry[]) {
    const poll = this.ledger.pollState();
    const result = observeUpdates(this.ledger, { entries }, poll, this.options.now());
    if (JSON.stringify(poll.observed) !== JSON.stringify(result.observed)) {
      poll.observed = result.observed;
      this.ledger.writePollState(poll);
    }
    return result.updates;
  }

  currentProof() {
    return this.proof ? structuredClone(this.proof) : null;
  }

  async refresh(manual = false): Promise<RefreshResult> {
    if (this.running) throw new Error("Marketplace refresh already running");
    this.running = true;
    try {
      const now = this.options.now();
      const poll = this.ledger.pollState();
      const indexDue =
        manual || this.index === null || due(poll.indexCheckedAt, now, INDEX_INTERVAL);
      const revocationDue =
        manual || indexDue || due(poll.revocationsCheckedAt, now, REVOCATION_INTERVAL);
      if (!revocationDue) {
        if (this.index && Date.parse(this.index.expiresAt) <= now) {
          this.index = null;
          this.proof = null;
          this.updates = [];
          return { index: null, updates: [] };
        }
        const observed = this.index && observeUpdates(this.ledger, this.index, poll, now);
        if (observed) {
          this.updates = observed.updates;
          if (JSON.stringify(poll.observed) !== JSON.stringify(observed.observed)) {
            poll.observed = observed.observed;
            this.ledger.writePollState(poll);
          }
        }
        return { index: this.index, updates: this.updates };
      }
      // Revocations are independent of an available index. Accept them before fetching the index.
      const [delegation, revocations] = await Promise.all([
        fetchSigned(this.options, "delegation"),
        fetchSigned(this.options, "revocations"),
      ]);
      await this.options.underAdmissionBarrier(async () => {
        this.ledger.acceptDelegation(this.options.root, delegation, now);
        this.ledger.acceptRevocations(this.options.root, delegation, revocations, now);
        await this.options.reconcileTrust(this.ledger.trust());
      });
      poll.revocationsCheckedAt = now;
      this.ledger.writePollState(poll);
      if (indexDue) {
        try {
          const index = await fetchSigned(this.options, "index");
          this.index = await this.options.underAdmissionBarrier(async () =>
            this.ledger.acceptIndex(this.options.root, delegation, index, now),
          );
          this.proof = { delegation, index, revocations };
          poll.indexCheckedAt = now;
        } catch (error) {
          this.index = null;
          this.proof = null;
          this.updates = [];
          return {
            index: null,
            updates: [],
            indexError: error instanceof Error ? error.message : "Index unavailable",
          };
        }
      } else if (this.index?.epoch !== this.ledger.trust().epoch) {
        this.index = null;
        this.proof = null;
      } else if (this.proof) {
        this.proof = { ...this.proof, delegation, revocations };
      }
      if (this.index && Date.parse(this.index.expiresAt) > now) {
        const observed = observeUpdates(this.ledger, this.index, poll, now);
        this.updates = observed.updates;
        poll.observed = observed.observed;
      } else {
        this.index = null;
        this.proof = null;
        this.updates = [];
      }
      this.ledger.writePollState(poll);
      return { index: this.index, updates: this.updates };
    } finally {
      this.running = false;
    }
  }
}
