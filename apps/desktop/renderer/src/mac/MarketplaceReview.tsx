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
import {
  AccessNotice,
  Action,
  Group,
  Manifest,
  Notice,
  Row,
  sourceLabel,
} from "./marketplace-controls";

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
              {request?.offline
                ? "The Marketplace files couldn’t be verified. Select the archives, current signed catalog, delegation, revocations and matching signatures together. For a pack, include every pinned member archive and proof."
                : "The change couldn’t be completed. Check for updates and review it again."}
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
                  {plugin.firstPublisher && plugin.current && (
                    <Notice title={`First plugin from ${plugin.current.publisher}`}>
                      This publisher’s identity hasn’t been verified.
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
                      firstPublisher,
                      members,
                    }) => (
                      <div key={key} className="space-y-1 py-2">
                        <Row
                          title={pack.label}
                          description={`${previous && current && previous.version !== current.version ? `${previous.version} → ${current.version} · ` : ""}${pack.members.length} plugins · ${status === "changed" ? "Changed by you" : status}${publisher ? ` · ${publisher} · Unverified publisher` : ""}`}
                        />
                        {firstPublisher && publisher && (
                          <Notice title={`First pack from ${publisher}`}>
                            This publisher’s identity hasn’t been verified.
                          </Notice>
                        )}
                        {members.map((member) => (
                          <Row
                            key={member.id}
                            title={member.label}
                            description={`${member.publisher} · ${member.version} · ${sourceLabel(member.source)} · ${member.status}`}
                          />
                        ))}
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
                  {review.deleteData.map((id) => (
                    <Row
                      key={id}
                      title={id}
                      description="Kept settings, credentials and plugin data"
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
