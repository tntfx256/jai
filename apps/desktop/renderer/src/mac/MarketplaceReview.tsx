import * as React from "react";
import { RefreshCw } from "lucide-react";
import { Button } from "@jai/ui/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@jai/ui/components/ui/dialog";
import type { MarketplaceController } from "./useMarketplace";
import type { ReviewedArtifact } from "./marketplace-types";
import type { PackagePin } from "@jai/plugin-api/marketplace";
import {
  AccessNotice,
  Action,
  Group,
  Manifest,
  Notice,
  PublisherLabel,
  Row,
  sourceLabel,
} from "./marketplace-controls";

function ArtifactDetails({
  before,
  after,
}: {
  before: ReviewedArtifact | null;
  after: ReviewedArtifact | null;
}) {
  if (!before && !after) return null;
  const fields = [
    ["Package", "id"],
    ["Version", "version"],
    ["SHA-256", "sha256"],
    ["Source", "source"],
    ["Publisher", "publisher"],
    ["Publisher ID", "publisherId"],
    ["Publisher lineage", "publisherLineageId"],
    ["Signing key fingerprint", "keyId"],
    ["Signing policy", "policy"],
    ["Publisher proof SHA-256", "publisherProofSha256"],
    ["Continuity proof SHA-256", "continuityProofSha256"],
  ] as const;
  return (
    <details className="text-xs">
      <summary className="cursor-pointer text-[var(--link)]">Package verification details</summary>
      {fields.map(([label, key]) => {
        const old = before?.[key],
          next = after?.[key];
        if (!old && !next) return null;
        return (
          <Row
            key={key}
            title={label}
            description={
              <span className="break-all">
                {before && after && old !== next
                  ? `${old ?? "None"} → ${next ?? "None"}`
                  : (next ?? old)}
              </span>
            }
          />
        );
      })}
    </details>
  );
}

function PinDetails({ before, after }: { before: PackagePin | null; after: PackagePin | null }) {
  return (
    <div className="space-y-1 text-xs break-all text-muted-foreground">
      {[before, after].flatMap((pin, index) =>
        pin
          ? [
              <div key={index}>
                <strong>{index === 0 ? "Before" : "After"}</strong> · {pin.version}
                <p>SHA-256 {pin.sha256}</p>
                <p>
                  Publisher {pin.identity.publisherId} · {pin.identity.lineageId}
                </p>
                <p>
                  Key {pin.identity.keyId} · {pin.identity.policy}
                </p>
              </div>,
            ]
          : [],
      )}
    </div>
  );
}

export function MarketplaceReviewDialog({ market }: { market: MarketplaceController }) {
  const { phase, request, review } = market;
  const cancelRef = React.useRef<HTMLButtonElement>(null);
  const [deleteData, setDeleteData] = React.useState(false);
  React.useEffect(() => setDeleteData(false), [review?.token]);
  const replacement = review?.plugins.find(
    (plugin) =>
      plugin.current &&
      !plugin.previous &&
      review.plugins.some((prior) => prior.id === plugin.id && prior.previous && !prior.current),
  );
  const removed = review?.plugins.filter((plugin) => !plugin.current && plugin.previous) ?? [];
  const removeTarget =
    request?.lifecycleKind === "remove" && removed.length === 1 && !replacement
      ? removed[0]
      : undefined;
  const isDelete = request?.lifecycleKind === "delete-data";
  const destructive =
    isDelete || request?.lifecycleKind === "remove" || request?.lifecycleKind === "remove-pack";
  const changedArtifact = review?.plugins.some(
    (plugin) =>
      plugin.current &&
      (!plugin.previous || plugin.hash !== plugin.previousHash || plugin.approvalReset),
  );
  return (
    <Dialog
      open={phase !== null}
      onOpenChange={(open) => {
        if (!open && phase !== "applying") void market.cancel();
      }}
      onOpenChangeComplete={(open) => {
        if (!open) market.restoreFocus();
      }}
    >
      <DialogContent
        className="flex max-h-[85vh] max-w-xl flex-col gap-3 overflow-hidden"
        initialFocus={cancelRef}
        showCloseButton={false}
      >
        <DialogHeader>
          <DialogTitle>
            {phase === "applying"
              ? "Applying changes…"
              : replacement
                ? `Replace ${replacement.current?.label ?? replacement.id}?`
                : (request?.title ?? "Marketplace")}
          </DialogTitle>
          <DialogDescription>
            {request?.intent
              ? "Opened from Marketplace. Review the exact package before installation."
              : request?.offline
                ? "Choose the downloaded archives and their signed Marketplace files together."
                : "Review the requested changes before continuing."}
          </DialogDescription>
        </DialogHeader>
        <div className="min-h-0 space-y-3 overflow-auto">
          {phase === "preparing" && (
            <p role="status" className="flex items-center gap-2 text-sm">
              <RefreshCw className="size-4 animate-spin" />
              Checking package and current trust…
            </p>
          )}
          {phase === "applying" && (
            <p role="status" className="flex items-center gap-2 text-sm">
              <RefreshCw className="size-4 animate-spin" />
              Applying verified changes…
            </p>
          )}
          {phase === "error" && (
            <p role="alert" className="text-sm text-destructive">
              {market.reviewError ??
                (request?.offline
                  ? "The Marketplace files couldn’t be verified. Select the archives, current signed catalog, delegation, revocations and matching signatures together. For a pack, include every pinned member archive and proof."
                  : "The change couldn’t be completed. Check for updates and review it again.")}
            </p>
          )}
          {review && (
            <>
              {review.warnings.map((warning) => (
                <Notice
                  key={warning}
                  title={isDelete ? "This cannot be undone" : "Review this change"}
                  warning
                >
                  {warning}
                </Notice>
              ))}
              {review.personalList && (
                <Notice title="This list was made by a person, not checked">
                  Each individual member is verified against current Marketplace proof. The list
                  itself is unverified.
                </Notice>
              )}
              {replacement && (
                <Notice
                  title={`This changes the source or publisher of ${replacement.current?.label ?? replacement.id}`}
                  warning
                >
                  The replacement cannot access the previous installation’s private data.
                </Notice>
              )}
              {request?.lifecycleKind === "remove-direct" && (
                <Notice title="Shared installation">
                  The other owners keep their copies and data.
                </Notice>
              )}
              {request?.lifecycleKind === "remove-pack" && (
                <Notice
                  title={`${removed.length} plugins will be removed; ${review.plugins.length - removed.length} affected plugins will stay`}
                >
                  Other owners and manually chosen settings are kept.
                </Notice>
              )}
              {request?.lifecycleKind === "rollback" && (
                <Notice title="The previous version is available">
                  JAI will recheck the package and trust. Your data remains.
                </Notice>
              )}
              {review.setupChanges.length > 0 && (
                <Group title="Changes to your setup">
                  {review.setupChanges.map((change, index) => (
                    <Row
                      key={`${change.label}:${index}`}
                      title={change.label}
                      description={`${change.before} → ${change.after}`}
                    />
                  ))}
                </Group>
              )}
              {changedArtifact && <AccessNotice />}
              {review.plugins.map((plugin) => (
                <div key={plugin.lineage} className="space-y-2">
                  <p className="text-xs font-medium text-muted-foreground">
                    {!plugin.current
                      ? "Remove"
                      : plugin.desired === "off"
                        ? "Turn off"
                        : plugin.previous
                          ? "Change"
                          : "Install"}
                  </p>
                  {plugin.firstPublisher && plugin.current && !plugin.official && (
                    <Notice title={`First plugin from ${plugin.current.publisher}`}>
                      This publisher’s identity hasn’t been verified.
                    </Notice>
                  )}
                  {plugin.rotated && (
                    <Notice title="Publisher signing key changed">
                      The previous and new keys signed the verified transition. Review the new key
                      and package before continuing.
                    </Notice>
                  )}
                  {plugin.approvalReset && (
                    <Notice
                      title={
                        plugin.declarationChanges.some((change) => change.widened)
                          ? "This plugin is asking for more access"
                          : "Approvals will be reset"
                      }
                      warning
                    >
                      Review the new declarations. Previous approvals for this version do not carry
                      over.
                    </Notice>
                  )}
                  {plugin.previous && plugin.current && plugin.previousHash !== plugin.hash && (
                    <Row
                      title="Version"
                      description={`${plugin.previous.version} → ${plugin.current.version}`}
                    />
                  )}
                  {plugin.declarationChanges.length > 0 && (
                    <Group title="Changed access">
                      {plugin.declarationChanges.map((change) => (
                        <Row
                          key={change.label}
                          title={`${change.label}${change.widened ? " · More access" : ""}`}
                          description={
                            <>
                              <span className="block">Before: {change.before}</span>
                              <span className="block">After: {change.after}</span>
                            </>
                          }
                        />
                      ))}
                    </Group>
                  )}
                  <Manifest
                    manifest={plugin.current ?? plugin.previous!}
                    source={plugin.source}
                    hash={plugin.hash}
                    official={plugin.official}
                  />
                  <ArtifactDetails
                    before={plugin.previousArtifact}
                    after={plugin.currentArtifact}
                  />
                  {JSON.stringify(plugin.previousOwners) !== JSON.stringify(plugin.owners) && (
                    <Row
                      title="Owners"
                      description={`${plugin.previousOwners.map((id) => plugin.ownerLabels.find((owner) => owner.id === id)?.label ?? id).join(", ") || "None"} → ${plugin.owners.map((id) => plugin.ownerLabels.find((owner) => owner.id === id)?.label ?? id).join(", ") || "None"}`}
                    />
                  )}
                </div>
              ))}
              {review.packs.length > 0 && (
                <Group title="Packs">
                  {review.packs.map(
                    ({
                      key,
                      pack,
                      status,
                      previous,
                      current,
                      publisher,
                      official,
                      firstPublisher,
                      members,
                      previousArtifact,
                      currentArtifact,
                      rotated,
                      pins,
                    }) => (
                      <div key={key} className="space-y-1 py-2">
                        <Row
                          title={pack.label}
                          description={`${previous && current && previous.version !== current.version ? `${previous.version} → ${current.version} · ` : ""}${pack.members.length} plugins · ${status === "changed" ? "Changed by you" : status}${publisher ? ` · ${publisher}` : ""}`}
                          badge={<PublisherLabel official={official} source={pack.source} />}
                        />
                        {firstPublisher && publisher && !official && (
                          <Notice title={`First pack from ${publisher}`}>
                            This publisher’s identity hasn’t been verified.
                          </Notice>
                        )}
                        {rotated && (
                          <Notice title="Pack signing key changed">
                            The previous and new keys signed the verified transition.
                          </Notice>
                        )}
                        <ArtifactDetails before={previousArtifact} after={currentArtifact} />
                        {members.map((member) => (
                          <Row
                            key={member.id}
                            title={member.label}
                            description={`${member.publisher} · ${member.version} · ${sourceLabel(member.source)} · ${member.status}`}
                            badge={
                              <PublisherLabel official={member.official} source={member.source} />
                            }
                          />
                        ))}
                        <details className="text-xs">
                          <summary className="cursor-pointer text-[var(--link)]">
                            Exact member versions and publisher keys
                          </summary>
                          {pins.map((pin) => (
                            <div key={pin.id} className="py-2">
                              <strong>{pin.id}</strong>
                              <PinDetails before={pin.before} after={pin.after} />
                            </div>
                          ))}
                        </details>
                      </div>
                    ),
                  )}
                </Group>
              )}
              {removeTarget && (
                <div className="space-y-2">
                  <Notice title="Data is kept by default">
                    The installed files will be removed. Keep private data for a future reinstall.
                  </Notice>
                  <label className="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      checked={deleteData}
                      onChange={(event) => setDeleteData(event.target.checked)}
                    />{" "}
                    Also delete plugin data
                  </label>
                </div>
              )}
              {review.deleteData.length > 0 && (
                <Group title="Private data to delete">
                  {review.deletionTargets.map(({ id, lineage }) => (
                    <Row
                      key={lineage}
                      title={id}
                      description={
                        <>
                          <span className="block">Kept settings, credentials and plugin data</span>
                          <span className="block break-all">Installation {lineage}</span>
                        </>
                      }
                    />
                  ))}
                </Group>
              )}
            </>
          )}
        </div>
        <DialogFooter>
          {phase !== "applying" && (
            <Button
              ref={cancelRef}
              size="sm"
              variant="outline"
              onClick={() => void market.cancel()}
            >
              Cancel
            </Button>
          )}
          {phase === "review" && (
            <Action
              primary
              destructive={destructive}
              onClick={() => void market.approve(deleteData ? removeTarget?.lineage : undefined)}
            >
              {replacement ? "Replace Plugin" : (request?.approveLabel ?? "Confirm")}
            </Action>
          )}
          {phase === "error" && (
            <Action primary onClick={market.retry}>
              Review Again
            </Action>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
