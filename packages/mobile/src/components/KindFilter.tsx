/**
 * Active tab filter by card type (#204): "All" plus one chip per kind present,
 * each with its count. Hidden when the room holds only one kind. Pure
 * presentational; RoomGrid derives the counts and the effective filter.
 */
import { ToggleGroup, ToggleGroupItem } from "@room/ui";
import type { AgentKind } from "../agent-ext.js";
import type { RoomFilter } from "../prefs.js";

const KIND_ORDER: readonly AgentKind[] = ["t3", "site", "team", "claude"];
const KIND_LABEL: Record<AgentKind, string> = {
  t3: "T3",
  site: "Sites",
  team: "Teams",
  claude: "Claude",
};

interface KindFilterProps {
  counts: ReadonlyMap<AgentKind, number>;
  total: number;
  value: RoomFilter;
  onChange: (value: RoomFilter) => void;
}

export function KindFilter({ counts, total, value, onChange }: KindFilterProps) {
  const kinds = KIND_ORDER.filter((k) => (counts.get(k) ?? 0) > 0);
  if (kinds.length < 2) return null;
  const chip = (key: RoomFilter, label: string, count: number) => (
    <ToggleGroupItem
      key={key}
      value={key}
      aria-label={`${label}, ${count}`}
      className="h-8 shrink-0 gap-1.5 rounded-[8px_2px_2px_2px] border border-line px-2.5 text-[13px] data-[state=on]:border-rig-amber-dim"
    >
      {label}
      <span aria-hidden className="font-[family-name:var(--rig-mono)] text-[11px] text-fg-faint">
        {count}
      </span>
    </ToggleGroupItem>
  );
  return (
    <ToggleGroup
      type="single"
      value={value}
      // Radix sends "" when the active chip is tapped again; keep a selection.
      onValueChange={(v) => {
        if (v) onChange(v as RoomFilter);
      }}
      aria-label="Filter by card type"
      className="mb-3 flex gap-1.5 overflow-x-auto"
    >
      {chip("all", "All", total)}
      {kinds.map((k) => chip(k, KIND_LABEL[k], counts.get(k) ?? 0))}
    </ToggleGroup>
  );
}
