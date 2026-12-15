// Dialogs for `@sokami/desktop-swarm`: Add Member and Git Worktree Inspect/Integrate.

import type { ModelId, ProjectId, SwarmId } from "@sokami/contracts";
import type { Translate } from "@sokami/desktop-i18n";
import type {
  GitIntegrateStrategy,
  ManagedWorktreeInspectResult,
  ManagedWorktreeIntegrateResult,
} from "@sokami/host-git/protocol";
import type { SwarmMember, SwarmWorkspaceInput } from "@sokami/host-swarm/protocol";
import { Alert, AlertDescription } from "@sokami/ui-desktop/components/alert";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@sokami/ui-desktop/components/dialog";
import { Input } from "@sokami/ui-desktop/components/input";
import { Label } from "@sokami/ui-desktop/components/label";
import { ScrollArea, ScrollBar } from "@sokami/ui-desktop/components/scroll-area";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@sokami/ui-desktop/components/select";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Textarea } from "@sokami/ui-desktop/components/textarea";
import { AlertTriangle, GitBranch, GitMerge } from "lucide-react";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";

export interface ModelOption {
  readonly id: ModelId;
  readonly label: string;
}

export interface AddMemberPayload {
  readonly name: string;
  readonly brief: string;
  readonly modelId?: ModelId;
  readonly workspace: SwarmWorkspaceInput;
  readonly fork?: string;
  readonly n?: number;
  readonly tasks?: readonly string[];
}

export interface AddMemberDialogProps {
  readonly open: boolean;
  readonly t: Translate;
  readonly models: readonly ModelOption[];
  readonly forkableMembers: readonly SwarmMember[];
  readonly hasProject: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onSubmit: (payload: AddMemberPayload) => Promise<void>;
}

const INHERIT_MODEL_VALUE = "__inherit__";
const FORK_FRESH_VALUE = "__fresh__";
const MAX_BATCH = 16;

export function AddMemberDialog({
  open,
  t,
  models,
  forkableMembers,
  hasProject,
  onOpenChange,
  onSubmit,
}: AddMemberDialogProps) {
  const idPrefix = useId();
  const [name, setName] = useState("");
  const [brief, setBrief] = useState("");
  const [modelValue, setModelValue] = useState(INHERIT_MODEL_VALUE);
  const [workspace, setWorkspace] = useState<"inherit" | "worktree">("inherit");
  const [forkValue, setForkValue] = useState(FORK_FRESH_VALUE);
  const [shardsText, setShardsText] = useState("");
  const [copiesText, setCopiesText] = useState("1");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const submitSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      submitSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    submitSeqRef.current += 1;
    setName("");
    setBrief("");
    setModelValue(INHERIT_MODEL_VALUE);
    setWorkspace("inherit");
    setForkValue(FORK_FRESH_VALUE);
    setShardsText("");
    setCopiesText("1");
    setError(null);
    setSubmitting(false);
  }, [open]);

  // Reset stale select values if underlying options disappear while dialog is open.
  const effectiveModelValue =
    modelValue === INHERIT_MODEL_VALUE || models.some((m) => m.id === modelValue) ? modelValue : INHERIT_MODEL_VALUE;
  const effectiveForkValue =
    forkValue === FORK_FRESH_VALUE || forkableMembers.some((m) => m.name === forkValue) ? forkValue : FORK_FRESH_VALUE;
  const effectiveWorkspace: "inherit" | "worktree" = hasProject ? workspace : "inherit";

  const parsedShards = shardsText
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  const selectedModelLabel =
    effectiveModelValue === INHERIT_MODEL_VALUE
      ? t("swarm.addDialog.modelInherit")
      : (models.find((m) => m.id === effectiveModelValue)?.label ?? effectiveModelValue);

  const selectedForkLabel =
    effectiveForkValue === FORK_FRESH_VALUE
      ? t("swarm.addDialog.forkFresh")
      : t("swarm.addDialog.forkFrom", { name: effectiveForkValue });

  const handleSubmit = async (event?: FormEvent): Promise<void> => {
    event?.preventDefault();
    if (submitting) return;
    const trimmedName = name.trim().toLowerCase();
    const trimmedBrief = brief.trim();
    if (trimmedName.length === 0 || trimmedBrief.length === 0) {
      setError(t("swarm.addDialog.validationRequired"));
      return;
    }
    if (parsedShards.length > MAX_BATCH) {
      setError(t("swarm.addDialog.validationShardsLimit", { count: parsedShards.length }));
      return;
    }
    let validatedCopies: number | undefined;
    if (parsedShards.length === 0) {
      const trimmedCopies = copiesText.trim();
      if (!/^\d+$/u.test(trimmedCopies)) {
        setError(t("swarm.addDialog.validationCopies"));
        return;
      }
      const parsedCopies = Number.parseInt(trimmedCopies, 10);
      if (!Number.isInteger(parsedCopies) || parsedCopies < 1 || parsedCopies > MAX_BATCH) {
        setError(t("swarm.addDialog.validationCopies"));
        return;
      }
      if (parsedCopies > 1) validatedCopies = parsedCopies;
    }

    const seq = ++submitSeqRef.current;
    setSubmitting(true);
    setError(null);
    try {
      const payload: AddMemberPayload = {
        name: trimmedName,
        brief: trimmedBrief,
        workspace: effectiveWorkspace,
        ...(effectiveModelValue !== INHERIT_MODEL_VALUE ? { modelId: effectiveModelValue as ModelId } : {}),
        ...(effectiveForkValue !== FORK_FRESH_VALUE ? { fork: effectiveForkValue } : {}),
        ...(parsedShards.length > 0
          ? { tasks: parsedShards }
          : validatedCopies !== undefined
            ? { n: validatedCopies }
            : {}),
      };
      await onSubmit(payload);
      if (mountedRef.current && seq === submitSeqRef.current) onOpenChange(false);
    } catch (err) {
      if (mountedRef.current && seq === submitSeqRef.current)
        setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current && seq === submitSeqRef.current) setSubmitting(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && submitting) return;
        onOpenChange(next);
      }}
    >
      <DialogContent showCloseButton closeLabel={t("swarm.closeLabel")} className="sm:max-w-md">
        <DialogHeader className="pr-10">
          <DialogTitle>{t("swarm.addDialog.title")}</DialogTitle>
          <DialogDescription>{t("swarm.addDialog.description")}</DialogDescription>
        </DialogHeader>

        <form className="flex min-w-0 flex-col gap-3" onSubmit={(e) => void handleSubmit(e)}>
          {error !== null ? (
            <Alert variant="destructive">
              <AlertTriangle className="size-4" aria-hidden="true" />
              <AlertDescription className="text-xs">{error}</AlertDescription>
            </Alert>
          ) : null}

          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`${idPrefix}-name`} className="text-xs">
              {t("swarm.addDialog.nameLabel")}
            </Label>
            <Input
              id={`${idPrefix}-name`}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t("swarm.addDialog.namePlaceholder")}
              disabled={submitting}
              autoFocus
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`${idPrefix}-brief`} className="text-xs">
              {t("swarm.addDialog.briefLabel")}
            </Label>
            <Textarea
              id={`${idPrefix}-brief`}
              value={brief}
              onChange={(e) => setBrief(e.target.value)}
              placeholder={t("swarm.addDialog.briefPlaceholder")}
              rows={3}
              disabled={submitting}
            />
          </div>

          <div className="grid grid-cols-2 gap-2.5">
            <div className="flex min-w-0 flex-col gap-1.5">
              <Label id={`${idPrefix}-model-label`} htmlFor={`${idPrefix}-model`} className="text-xs">
                {t("swarm.addDialog.modelLabel")}
              </Label>
              <Select
                value={effectiveModelValue}
                onValueChange={(next) => {
                  if (next !== null) setModelValue(next);
                }}
                disabled={submitting}
              >
                <SelectTrigger
                  id={`${idPrefix}-model`}
                  aria-labelledby={`${idPrefix}-model-label`}
                  className="w-full"
                  size="sm"
                >
                  <SelectValue>{selectedModelLabel}</SelectValue>
                </SelectTrigger>
                <SelectContent aria-label={t("swarm.addDialog.modelLabel")}>
                  <SelectItem value={INHERIT_MODEL_VALUE}>{t("swarm.addDialog.modelInherit")}</SelectItem>
                  {models.map((m) => (
                    <SelectItem key={m.id} value={m.id}>
                      {m.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="flex min-w-0 flex-col gap-1.5">
              <Label id={`${idPrefix}-fork-label`} htmlFor={`${idPrefix}-fork`} className="text-xs">
                {t("swarm.addDialog.forkLabel")}
              </Label>
              <Select
                value={effectiveForkValue}
                onValueChange={(next) => {
                  if (next !== null) setForkValue(next);
                }}
                disabled={submitting}
              >
                <SelectTrigger
                  id={`${idPrefix}-fork`}
                  aria-labelledby={`${idPrefix}-fork-label`}
                  className="w-full"
                  size="sm"
                >
                  <SelectValue>{selectedForkLabel}</SelectValue>
                </SelectTrigger>
                <SelectContent aria-label={t("swarm.addDialog.forkLabel")}>
                  <SelectItem value={FORK_FRESH_VALUE}>{t("swarm.addDialog.forkFresh")}</SelectItem>
                  {forkableMembers.map((m) => (
                    <SelectItem key={m.name} value={m.name}>
                      {t("swarm.addDialog.forkFrom", { name: m.name })}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="flex min-w-0 flex-col gap-1.5">
            <Label id={`${idPrefix}-ws-label`} htmlFor={`${idPrefix}-ws`} className="text-xs">
              {t("swarm.addDialog.workspaceLabel")}
            </Label>
            <Select
              value={effectiveWorkspace}
              onValueChange={(next) => {
                if (next === "inherit" || next === "worktree") setWorkspace(next);
              }}
              disabled={submitting}
            >
              <SelectTrigger
                id={`${idPrefix}-ws`}
                aria-labelledby={`${idPrefix}-ws-label`}
                className="w-full"
                size="sm"
              >
                <SelectValue>
                  {effectiveWorkspace === "worktree"
                    ? t("swarm.addDialog.workspaceWorktree")
                    : t("swarm.addDialog.workspaceInherit")}
                </SelectValue>
              </SelectTrigger>
              <SelectContent aria-label={t("swarm.addDialog.workspaceLabel")}>
                <SelectItem value="inherit">{t("swarm.addDialog.workspaceInherit")}</SelectItem>
                {hasProject ? <SelectItem value="worktree">{t("swarm.addDialog.workspaceWorktree")}</SelectItem> : null}
              </SelectContent>
            </Select>
          </div>

          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`${idPrefix}-shards`} className="text-xs">
              {t("swarm.addDialog.shardsLabel")}
            </Label>
            <Textarea
              id={`${idPrefix}-shards`}
              value={shardsText}
              onChange={(e) => setShardsText(e.target.value)}
              placeholder={t("swarm.addDialog.shardsPlaceholder")}
              rows={2}
              className="font-mono text-xs"
              disabled={submitting}
            />
          </div>

          {parsedShards.length === 0 ? (
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={`${idPrefix}-copies`} className="text-xs">
                {t("swarm.addDialog.copiesLabel")}
              </Label>
              <Input
                id={`${idPrefix}-copies`}
                type="number"
                min={1}
                max={MAX_BATCH}
                value={copiesText}
                onChange={(e) => setCopiesText(e.target.value)}
                disabled={submitting}
              />
            </div>
          ) : null}

          <DialogFooter className="pt-1">
            <Button type="button" variant="outline" size="sm" disabled={submitting} onClick={() => onOpenChange(false)}>
              {t("swarm.action.cancel")}
            </Button>
            <Button type="submit" size="sm" disabled={submitting}>
              {submitting ? <Spinner className="size-3.5" /> : null}
              <span>{submitting ? t("swarm.addDialog.submitting") : t("swarm.addDialog.submit")}</span>
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export interface WorktreeReviewDialogProps {
  readonly swarmId: SwarmId | null;
  readonly member: SwarmMember | null;
  readonly projectId: ProjectId | null;
  readonly t: Translate;
  readonly onOpenChange: (open: boolean) => void;
  readonly onInspect: (
    projectId: ProjectId,
    path: string,
    baseBranch?: string,
  ) => Promise<ManagedWorktreeInspectResult>;
  readonly onIntegrate: (
    swarmId: SwarmId,
    memberName: string,
    targetBranch: string | undefined,
    strategy: GitIntegrateStrategy,
  ) => Promise<ManagedWorktreeIntegrateResult>;
}

const STRATEGIES: readonly GitIntegrateStrategy[] = ["merge", "squash", "cherry_pick", "patch"];

function strategyLabel(t: Translate, strategy: GitIntegrateStrategy): string {
  switch (strategy) {
    case "merge":
      return t("swarm.worktree.strategyMerge");
    case "squash":
      return t("swarm.worktree.strategySquash");
    case "cherry_pick":
      return t("swarm.worktree.strategyCherryPick");
    case "patch":
      return t("swarm.worktree.strategyPatch");
  }
}

export function WorktreeReviewDialog({
  swarmId,
  member,
  projectId,
  t,
  onOpenChange,
  onInspect,
  onIntegrate,
}: WorktreeReviewDialogProps) {
  const idPrefix = useId();
  const [loading, setLoading] = useState(false);
  const [info, setInfo] = useState<ManagedWorktreeInspectResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [strategy, setStrategy] = useState<GitIntegrateStrategy>("squash");
  const [integrating, setIntegrating] = useState(false);
  const [result, setResult] = useState<ManagedWorktreeIntegrateResult | null>(null);

  const mountedRef = useRef(true);
  const opSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      opSeqRef.current += 1;
    };
  }, []);

  const open = member !== null && member.worktreePath !== null;
  const wtPath = member?.worktreePath ?? null;
  const baseBranch = member?.worktreeBaseBranch ?? undefined;
  const isMemberWorking = member?.state === "working";

  useEffect(() => {
    opSeqRef.current += 1;
    setInfo(null);
    setResult(null);
    setError(null);
    setIntegrating(false);

    if (!open || wtPath === null) {
      setLoading(false);
      return;
    }
    if (projectId === null) {
      setLoading(false);
      setError(t("swarm.worktree.noProject"));
      return;
    }
    const seq = opSeqRef.current;
    setLoading(true);
    void onInspect(projectId, wtPath, baseBranch)
      .then((res) => {
        if (mountedRef.current && opSeqRef.current === seq) setInfo(res);
      })
      .catch((err: unknown) => {
        if (mountedRef.current && opSeqRef.current === seq) {
          setInfo(null);
          setError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (mountedRef.current && opSeqRef.current === seq) setLoading(false);
      });
  }, [open, projectId, wtPath, baseBranch, onInspect, t]);

  const handleIntegrate = async (): Promise<void> => {
    if (swarmId === null || member === null || projectId === null || wtPath === null || integrating || isMemberWorking)
      return;
    const seq = ++opSeqRef.current;
    setIntegrating(true);
    setError(null);
    setResult(null);
    try {
      const res = await onIntegrate(swarmId, member.name, info?.baseBranch ?? baseBranch, strategy);
      if (!mountedRef.current || opSeqRef.current !== seq) return;
      setResult(res);
      if (res.ok) {
        const refreshed = await onInspect(projectId, wtPath, baseBranch).catch(() => null);
        if (mountedRef.current && opSeqRef.current === seq && refreshed !== null) {
          setInfo(refreshed);
        }
      }
    } catch (err) {
      if (mountedRef.current && opSeqRef.current === seq) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (mountedRef.current && opSeqRef.current === seq) {
        setIntegrating(false);
      }
    }
  };

  const targetBranch = info?.baseBranch ?? member?.worktreeBaseBranch ?? t("swarm.worktree.unknownBranch");

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && integrating) return;
        onOpenChange(next);
      }}
    >
      <DialogContent showCloseButton closeLabel={t("swarm.closeLabel")} className="sm:max-w-lg">
        <DialogHeader className="pr-10">
          <DialogTitle className="flex items-center gap-1.5">
            <GitBranch className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="truncate">{member === null ? "" : t("swarm.worktree.title", { name: member.name })}</span>
          </DialogTitle>
          {member !== null ? (
            <DialogDescription className="truncate font-mono text-xs">
              {t("swarm.worktree.description", {
                branch: member.worktreeBranch ?? "HEAD",
                base: targetBranch,
              })}
            </DialogDescription>
          ) : null}
        </DialogHeader>

        <div className="flex min-w-0 flex-col gap-3">
          {isMemberWorking ? (
            <Alert variant="warning">
              <AlertTriangle className="size-4" aria-hidden="true" />
              <AlertDescription className="text-xs">{t("swarm.worktree.workingWarning")}</AlertDescription>
            </Alert>
          ) : null}

          {loading ? (
            <div className="flex items-center gap-2 py-6 text-xs text-muted-foreground">
              <Spinner className="size-4" />
              <span>{t("swarm.worktree.loading")}</span>
            </div>
          ) : null}

          {error !== null ? (
            <Alert variant="destructive">
              <AlertTriangle className="size-4" aria-hidden="true" />
              <AlertDescription className="text-xs">{error}</AlertDescription>
            </Alert>
          ) : null}

          {result !== null ? (
            <Alert variant={result.ok ? "default" : "destructive"}>
              <AlertDescription className="text-xs">
                {result.conflicts !== undefined && result.conflicts.length > 0
                  ? t("swarm.worktree.conflicts", { files: result.conflicts.join(", ") })
                  : result.message}
              </AlertDescription>
            </Alert>
          ) : null}

          {info !== null ? (
            <>
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge variant="outline">
                  {t("swarm.worktree.aheadBehind", { ahead: info.aheadCount, behind: info.behindCount })}
                </Badge>
                {info.dirtyCount > 0 || info.untrackedCount > 0 ? (
                  <Badge variant="secondary">
                    {t("swarm.worktree.dirtyCount", { dirty: info.dirtyCount, untracked: info.untrackedCount })}
                  </Badge>
                ) : (
                  <Badge variant="secondary">{t("swarm.worktree.clean")}</Badge>
                )}
              </div>

              {info.changedFiles.length === 0 && info.aheadCount === 0 ? (
                <p className="text-xs text-muted-foreground">{t("swarm.worktree.noChanges")}</p>
              ) : (
                <div className="flex min-w-0 flex-col gap-1.5">
                  <span className="text-xs font-medium text-muted-foreground">
                    {t("swarm.worktree.changedFiles", { count: info.changedFiles.length })}
                  </span>
                  <ScrollArea className="max-h-40 rounded-md border border-border bg-muted/30 p-2">
                    <div className="flex flex-col gap-1 font-mono text-xs">
                      {info.changedFiles.map((file) => (
                        <div key={`${file.status}:${file.path}`} className="flex items-center gap-2">
                          <Badge variant="outline" className="h-4 min-w-6 justify-center px-1 text-xs">
                            {file.status}
                          </Badge>
                          <span className="truncate">{file.path}</span>
                        </div>
                      ))}
                    </div>
                  </ScrollArea>
                  {info.diffStat.trim().length > 0 ? (
                    <ScrollArea className="max-h-28 rounded-md border border-border bg-muted/20 p-2">
                      <code className="block font-mono text-xs whitespace-pre text-muted-foreground">
                        {info.diffStat}
                      </code>
                      <ScrollBar orientation="horizontal" />
                    </ScrollArea>
                  ) : null}
                </div>
              )}

              <div className="flex min-w-0 flex-col gap-1.5">
                <Label id={`${idPrefix}-strategy-label`} htmlFor={`${idPrefix}-strategy`} className="text-xs">
                  {t("swarm.worktree.strategyLabel")}
                </Label>
                <Select
                  value={strategy}
                  onValueChange={(next) => {
                    if (next === "merge" || next === "squash" || next === "cherry_pick" || next === "patch") {
                      setStrategy(next);
                    }
                  }}
                  disabled={integrating || isMemberWorking}
                >
                  <SelectTrigger
                    id={`${idPrefix}-strategy`}
                    aria-labelledby={`${idPrefix}-strategy-label`}
                    className="w-full"
                    size="sm"
                  >
                    <SelectValue>{strategyLabel(t, strategy)}</SelectValue>
                  </SelectTrigger>
                  <SelectContent aria-label={t("swarm.worktree.strategyLabel")}>
                    {STRATEGIES.map((item) => (
                      <SelectItem key={item} value={item}>
                        {strategyLabel(t, item)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </>
          ) : null}
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" size="sm" disabled={integrating} onClick={() => onOpenChange(false)}>
            {t("swarm.action.cancel")}
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={
              loading ||
              integrating ||
              isMemberWorking ||
              info === null ||
              (info.changedFiles.length === 0 && info.aheadCount === 0)
            }
            onClick={() => void handleIntegrate()}
          >
            {integrating ? <Spinner className="size-3.5" /> : <GitMerge className="size-3.5" aria-hidden="true" />}
            <span>
              {integrating ? t("swarm.worktree.integrating") : t("swarm.worktree.integrate", { branch: targetBranch })}
            </span>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
