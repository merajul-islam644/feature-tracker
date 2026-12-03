// Verification Scope card (spec section 11) — pick which checks run during
// verification. Nothing is pre-selected (user directive, 2026-10-03):
// every check starts unchecked and the user decides what runs.
// The device picker sizes the run's browser context (viewport + touch) so
// responsive layouts actually get exercised differently per preset.
//
// Under schema v2.1 the selection is PER-ENVIRONMENT and lives in the
// cloud: the card renders `blx_VerificationChecks` rows (the env's check
// set — built-ins plus the user's custom ones), and every toggle writes
// the row's `enabled` flag through the parent's mutation. Custom checks
// are rows too (source "custom") with inline add / edit / delete — no
// more localStorage catalog, so the list follows the user across devices.
//
// `readOnly` is the hard gate for every role outside tester/manager:
// QA state, so developer/viewer see the matrix but can't flip it (the
// mutations throw for them too — defense in depth).

import { useEffect, useMemo, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  ListChecks,
  MonitorSmartphone,
  Pencil,
  Plus,
  Save,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import type { EnvVerificationCheck } from "@/lib/blocks/data";
import {
  catalogCheckFor,
  catalogSectionFor,
  verificationChecks,
} from "@/data/issueTrackerConstants";
import type { VerificationCheckId } from "@/types/issue-tracker";

export type VerificationDevice = "desktop" | "mobile" | "tablet";

const DEVICE_OPTIONS: { value: VerificationDevice; label: string }[] = [
  { value: "desktop", label: "Desktop · 1280×800" },
  { value: "mobile", label: "Mobile · 390×844 (touch)" },
  { value: "tablet", label: "Tablet · 820×1180 (touch)" },
];

export interface CustomCheckPatch {
  label?: string;
  description?: string;
  recommended?: boolean;
}

interface Props {
  /** The environment's check rows, built-ins first (the hook sorts). */
  checks: EnvVerificationCheck[];
  /** Non-tester gate — render the matrix read-only. */
  readOnly?: boolean;
  /** Flip a row's enabled flag. The id is the row's checkId. */
  onToggle: (checkId: string) => void;
  onSelectAll: () => void;
  onClear: () => void;
  device: VerificationDevice;
  onDeviceChange: (device: VerificationDevice) => void;
  onAddCustom: (input: {
    label: string;
    description: string;
    recommended: boolean;
  }) => void;
  onUpdateCustom: (row: EnvVerificationCheck, patch: CustomCheckPatch) => void;
  onDeleteCustom: (row: EnvVerificationCheck) => void;
}

// One builtin row merged with its CURRENT catalog metadata. Stored rows keep
// the label/description they were seeded with — the catalog moves on
// (renames, richer descriptions, strategies), so the matrix merges this on
// display and the stored row stays the source of truth for `enabled` only.
interface MergedBuiltinCheck {
  row: EnvVerificationCheck;
  label: string;
  description: string;
  verifies?: string;
  section: "recommended" | "advanced" | "conditional";
  order: number;
}

export function VerificationScope({
  checks,
  readOnly = false,
  onToggle,
  onSelectAll,
  onClear,
  device,
  onDeviceChange,
  onAddCustom,
  onUpdateCustom,
  onDeleteCustom,
}: Props) {
  // Catalog order = menu order, deterministic regardless of when the env's
  // rows were seeded.
  const catalogOrder = useMemo(
    () => new Map(verificationChecks.map((c, i) => [c.id, i])),
    [],
  );
  const customRows = checks.filter((c) => c.source === "custom");
  const mergedBuiltins = useMemo<MergedBuiltinCheck[]>(() => {
    return checks
      .filter((c) => c.source === "builtin")
      .map((row) => {
        const known = catalogCheckFor(row.checkId);
        return {
          row,
          label: known?.label ?? row.label,
          description: known?.description ?? row.description,
          verifies: known?.verifies,
          section: catalogSectionFor(row.checkId, row.recommended),
          order: catalogOrder.get(row.checkId as VerificationCheckId) ?? 999,
        };
      })
      .sort((a, b) => a.order - b.order);
  }, [checks, catalogOrder]);

  const groups = {
    recommended: mergedBuiltins.filter((m) => m.section === "recommended"),
    advanced: mergedBuiltins.filter((m) => m.section === "advanced"),
    conditional: mergedBuiltins.filter((m) => m.section === "conditional"),
  };

  const selected = new Set(
    checks.filter((c) => c.enabled).map((c) => c.checkId),
  );
  const allCount = checks.length;
  const selectedCount = selected.size;

  return (
    <Card>
      <CardHeader className="flex flex-row items-start justify-between gap-2 space-y-0">
        <div>
          <CardTitle className="flex items-center gap-2 text-base">
            <ListChecks className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
            Verification Scope
          </CardTitle>
          <CardDescription>
            {selectedCount}/{allCount} checks selected
          </CardDescription>
        </div>
        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={onSelectAll}
            disabled={readOnly || selectedCount === allCount}
          >
            Select all
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={onClear}
            disabled={readOnly || selectedCount === 0}
          >
            Clear
          </Button>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex items-center gap-3 rounded-md border border-border bg-card p-3">
          <MonitorSmartphone
            className="h-4 w-4 shrink-0 text-muted-foreground"
            aria-hidden="true"
          />
          <div className="flex-1">
            <Label htmlFor="verification-device" className="cursor-pointer">
              <span className="block text-sm font-medium text-foreground">Device</span>
              <span className="mt-0.5 block text-xs text-muted-foreground">
                Viewport + touch emulation the next run uses.
              </span>
            </Label>
          </div>
          <Select
            id="verification-device"
            className="h-9 w-52 shrink-0"
            value={device}
            onChange={(e) =>
              onDeviceChange(e.target.value as VerificationDevice)
            }
            options={DEVICE_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
          />
        </div>
        <ScopeGroup
          title="Recommended"
          description="Core coverage — check the ones you want the AI to run."
          entries={groups.recommended}
          selected={selected}
          readOnly={readOnly}
          onToggle={onToggle}
          defaultOpen
        />
        <ScopeGroup
          title="Advanced"
          description="Deeper QA passes — planning, boundaries, persistence, API, RBAC, security, resilience."
          entries={groups.advanced}
          selected={selected}
          readOnly={readOnly}
          onToggle={onToggle}
        />
        <ScopeGroup
          title="Conditional"
          description="Feature-dependent scopes — a run classifies each NOT APPLICABLE (with reason) when the app lacks the feature."
          entries={groups.conditional}
          selected={selected}
          readOnly={readOnly}
          onToggle={onToggle}
        />
        <CustomScopeGroup
          rows={customRows}
          selected={selected}
          readOnly={readOnly}
          onToggle={onToggle}
          onAddCustom={onAddCustom}
          onUpdateCustom={onUpdateCustom}
          onDeleteCustom={onDeleteCustom}
        />
        {readOnly && (
          <p className="text-xs text-muted-foreground">
            Only testers and managers can change the verification scope for
            an environment — the matrix above reflects their setup.
          </p>
        )}
      </CardContent>
    </Card>
  );
}

interface GroupProps {
  title: string;
  description: string;
  entries: MergedBuiltinCheck[];
  selected: Set<string>;
  readOnly: boolean;
  onToggle: (id: string) => void;
  /** Open on first render — Recommended stays expanded; Advanced and
   *  Conditional start collapsed so 30 scopes don't drown the page. */
  defaultOpen?: boolean;
}

function ScopeGroup({
  title,
  description,
  entries,
  selected,
  readOnly,
  onToggle,
  defaultOpen = false,
}: GroupProps) {
  // Collapsed-by-default groups keep the matrix scannable; the state is
  // per-session view state, not user data — no persistence.
  const [open, setOpen] = useState(defaultOpen);
  if (entries.length === 0) return null;
  const selectedCount = entries.filter((e) => selected.has(e.row.checkId)).length;
  return (
    <div className="space-y-2">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center justify-between gap-2 rounded-md px-1 py-0.5 text-left hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        aria-expanded={open}
      >
        <span className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
          {open ? (
            <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
          )}
          {title}
        </span>
        <span className="flex items-center gap-1.5">
          {selectedCount > 0 && (
            <Badge variant="muted" className="text-[10px]">
              {selectedCount} on
            </Badge>
          )}
          <Badge variant="muted">{entries.length}</Badge>
        </span>
      </button>
      {open && (
        <>
          <p className="text-xs text-muted-foreground">{description}</p>
          <ul className="space-y-2">
            {entries.map((entry) => {
              const c = entry.row;
              const isOn = selected.has(c.checkId);
              return (
                <li
                  key={c.id}
                  className="flex items-start gap-3 rounded-md border border-border bg-card p-3"
                >
                  <Checkbox
                    id={`scope-${c.id}`}
                    checked={isOn}
                    onCheckedChange={() => onToggle(c.checkId)}
                    disabled={readOnly}
                    className="mt-0.5"
                  />
                  <Label
                    htmlFor={`scope-${c.id}`}
                    className={
                      readOnly
                        ? "flex-1 cursor-default opacity-80"
                        : "flex-1 cursor-pointer"
                    }
                  >
                    <span className="block text-sm font-medium text-foreground">{entry.label}</span>
                    {entry.description && (
                      <span className="mt-0.5 block text-xs text-muted-foreground">
                        {entry.description}
                      </span>
                    )}
                    {entry.verifies && (
                      <span className="mt-1 block text-xs text-muted-foreground/80">
                        Verifies: {entry.verifies}
                      </span>
                    )}
                  </Label>
                </li>
              );
            })}
          </ul>
        </>
      )}
    </div>
  );
}

// ────────────────────────────────────────────────────────────────────────────
//  Custom scope group — user-defined checks with inline add / edit / delete.
//  Mirrors the layout of `ScopeGroup` but each row gets a small kebab
//  (pencil + trash) so the user can manage the env's custom catalog
//  without leaving the page. The add row lives at the bottom; clicking
//  "+ Add custom scope" expands an inline form (label + description +
//  recommended toggle) that commits on Save — the new row is created
//  enabled, so it starts running with the next verification.
// ────────────────────────────────────────────────────────────────────────────

interface CustomGroupProps {
  rows: EnvVerificationCheck[];
  selected: Set<string>;
  readOnly: boolean;
  onToggle: (id: string) => void;
  onAddCustom: Props["onAddCustom"];
  onUpdateCustom: Props["onUpdateCustom"];
  onDeleteCustom: Props["onDeleteCustom"];
}

function CustomScopeGroup({
  rows,
  selected,
  readOnly,
  onToggle,
  onAddCustom,
  onUpdateCustom,
  onDeleteCustom,
}: CustomGroupProps) {
  return (
    <div className="space-y-2">
      <div className="flex items-baseline justify-between">
        <p className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
          <Sparkles className="h-3 w-3" aria-hidden="true" />
          Custom
        </p>
        <Badge variant="muted">{rows.length}</Badge>
      </div>
      <p className="text-xs text-muted-foreground">
        Your own checks for this environment. The AI uses the label and
        description as guidance when running — there's no fixed behaviour
        for them.
      </p>
      {rows.length > 0 && (
        <ul className="space-y-2">
          {rows.map((c) => (
            <CustomScopeRow
              key={c.id}
              check={c}
              isOn={selected.has(c.checkId)}
              readOnly={readOnly}
              onToggle={onToggle}
              onUpdate={onUpdateCustom}
              onDelete={onDeleteCustom}
            />
          ))}
        </ul>
      )}
      {!readOnly && <AddCustomScopeForm onAdd={onAddCustom} />}
    </div>
  );
}

interface RowProps {
  check: EnvVerificationCheck;
  isOn: boolean;
  readOnly: boolean;
  onToggle: (id: string) => void;
  onUpdate: CustomGroupProps["onUpdateCustom"];
  onDelete: CustomGroupProps["onDeleteCustom"];
}

function CustomScopeRow({
  check,
  isOn,
  readOnly,
  onToggle,
  onUpdate,
  onDelete,
}: RowProps) {
  // One row in edit mode at a time. We deliberately don't lift this
  // state up — only the row's own inputs need to know.
  const [editing, setEditing] = useState(false);
  const [draftLabel, setDraftLabel] = useState(check.label);
  const [draftDescription, setDraftDescription] = useState(check.description);
  const [draftRecommended, setDraftRecommended] = useState(check.recommended);

  // Re-sync the local form when the underlying row changes from
  // elsewhere (mutation invalidation, another tab). Same pattern as
  // SecretCard's edit form.
  useEffect(() => {
    if (!editing) {
      setDraftLabel(check.label);
      setDraftDescription(check.description);
      setDraftRecommended(check.recommended);
    }
  }, [editing, check.label, check.description, check.recommended]);

  const trimmedLabel = draftLabel.trim();
  const labelError = !trimmedLabel ? "Label is required." : null;
  const canSave = !labelError;

  const cancel = () => {
    setEditing(false);
    setDraftLabel(check.label);
    setDraftDescription(check.description);
    setDraftRecommended(check.recommended);
  };
  const save = () => {
    if (!canSave) return;
    onUpdate(check, {
      label: trimmedLabel,
      description: draftDescription.trim(),
      recommended: draftRecommended,
    });
    setEditing(false);
  };

  if (editing) {
    return (
      <li className="space-y-2 rounded-md border border-border bg-card p-3">
        <div className="space-y-2">
          <Label htmlFor={`custom-label-${check.id}`} className="text-xs">
            Label
          </Label>
          <Input
            id={`custom-label-${check.id}`}
            value={draftLabel}
            onChange={(e) => setDraftLabel(e.target.value)}
            placeholder="My custom check"
            aria-invalid={!!labelError}
            className={labelError ? "border-destructive" : undefined}
          />
          {labelError && (
            <p className="text-xs text-destructive">{labelError}</p>
          )}
        </div>
        <div className="space-y-2">
          <Label htmlFor={`custom-desc-${check.id}`} className="text-xs">
            Description (helps the AI know what to look for)
          </Label>
          <Input
            id={`custom-desc-${check.id}`}
            value={draftDescription}
            onChange={(e) => setDraftDescription(e.target.value)}
            placeholder="What should this check look for?"
          />
        </div>
        <label className="flex items-center gap-2 text-xs text-muted-foreground">
          <Checkbox
            checked={draftRecommended}
            onCheckedChange={(v) => setDraftRecommended(v === true)}
          />
          Recommended
        </label>
        <div className="flex items-center justify-end gap-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={cancel}
            aria-label={`Cancel editing ${check.label}`}
          >
            <X className="h-4 w-4" aria-hidden="true" />
            Cancel
          </Button>
          <Button
            type="button"
            variant="default"
            size="sm"
            onClick={save}
            disabled={!canSave}
            aria-label={`Save changes to ${check.label}`}
          >
            <Save className="h-4 w-4" aria-hidden="true" />
            Save
          </Button>
        </div>
      </li>
    );
  }

  return (
    <li className="flex items-start gap-3 rounded-md border border-border bg-card p-3">
      <Checkbox
        id={`scope-${check.id}`}
        checked={isOn}
        onCheckedChange={() => onToggle(check.checkId)}
        disabled={readOnly}
        className="mt-0.5"
      />
      <Label
        htmlFor={`scope-${check.id}`}
        className={
          readOnly
            ? "flex-1 cursor-default opacity-80"
            : "flex-1 cursor-pointer"
        }
      >
        <span className="flex items-baseline gap-1.5">
          <span className="text-sm font-medium text-foreground">
            {check.label}
          </span>
          {check.recommended && (
            <Badge variant="muted" className="text-[10px]">
              Recommended
            </Badge>
          )}
        </span>
        {check.description && (
          <span className="mt-0.5 block text-xs text-muted-foreground">
            {check.description}
          </span>
        )}
      </Label>
      {!readOnly && (
        <div className="flex items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={() => setEditing(true)}
            aria-label={`Edit ${check.label}`}
            className="h-8 w-8 text-muted-foreground hover:text-foreground"
          >
            <Pencil className="h-4 w-4" aria-hidden="true" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={() => onDelete(check)}
            aria-label={`Delete ${check.label}`}
            className="h-8 w-8 text-muted-foreground hover:text-destructive"
          >
            <Trash2 className="h-4 w-4" aria-hidden="true" />
          </Button>
        </div>
      )}
    </li>
  );
}

interface AddFormProps {
  onAdd: Props["onAddCustom"];
}

function AddCustomScopeForm({ onAdd }: AddFormProps) {
  const [open, setOpen] = useState(false);
  const [label, setLabel] = useState("");
  const [description, setDescription] = useState("");
  const [recommended, setRecommended] = useState(false);

  const trimmedLabel = label.trim();
  const labelError = !trimmedLabel ? "Label is required." : null;
  const canSave = !labelError;

  const reset = () => {
    setLabel("");
    setDescription("");
    setRecommended(false);
  };
  const cancel = () => {
    reset();
    setOpen(false);
  };
  const save = () => {
    if (!canSave) return;
    onAdd({
      label: trimmedLabel,
      description: description.trim(),
      recommended,
    });
    reset();
    setOpen(false);
  };

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="inline-flex items-center gap-1.5 rounded-md border border-dashed border-border bg-background px-3 py-1.5 text-xs font-medium text-muted-foreground hover:border-primary/40 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <Plus className="h-3.5 w-3.5" aria-hidden="true" />
        Add custom scope
      </button>
    );
  }

  return (
    <div className="space-y-2 rounded-md border border-dashed border-border bg-card p-3">
      <div className="space-y-2">
        <Label htmlFor="custom-add-label" className="text-xs">
          Label
        </Label>
        <Input
          id="custom-add-label"
          value={label}
          onChange={(e) => setLabel(e.target.value)}
          placeholder="My custom check"
          aria-invalid={!!labelError}
          className={labelError ? "border-destructive" : undefined}
        />
        {labelError && <p className="text-xs text-destructive">{labelError}</p>}
      </div>
      <div className="space-y-2">
        <Label htmlFor="custom-add-desc" className="text-xs">
          Description (helps the AI know what to look for)
        </Label>
        <Input
          id="custom-add-desc"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder="What should this check look for?"
        />
      </div>
      <label className="flex items-center gap-2 text-xs text-muted-foreground">
        <Checkbox
          checked={recommended}
          onCheckedChange={(v) => setRecommended(v === true)}
        />
        Recommended
      </label>
      <div className="flex items-center justify-end gap-2">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={cancel}
          aria-label="Cancel adding custom scope"
        >
          <X className="h-4 w-4" aria-hidden="true" />
          Cancel
        </Button>
        <Button
          type="button"
          variant="default"
          size="sm"
          onClick={save}
          disabled={!canSave}
          aria-label="Add custom scope"
        >
          <Save className="h-4 w-4" aria-hidden="true" />
          Add
        </Button>
      </div>
    </div>
  );
}
