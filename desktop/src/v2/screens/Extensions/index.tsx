// Extensions and tools screen (#13993): Open VSX browse is live; installs wait on the extension-host spike (#13985).
// Agent tools, Skills and Plugins list what trantor extensions reads; Model providers is the bottom bar's set (#14826).
import { useEffect, useState } from "react";
import type { SearchState } from "./hooks";
import type { ScreenProps } from "../..";
import type { BalanceRow } from "../../../features/fleet/balanceChips";
import { Detail } from "./Detail";
import { useOpenVsxSearch } from "./hooks";
import { InstalledDetail, InstalledList } from "./Installed";
import { itemKey, itemsOf, useInventory, type InstalledItem, type InventoryKind, type InventoryState } from "./inventory";
import type { Ext, SortKey } from "./openvsx";
import { ProviderDetail, ProvidersList } from "./Providers";
import { Rail, useProviders, type Category } from "./Rail";
import { Results } from "./Results";

export function ExtensionsScreen({ client, project }: ScreenProps) {
  const [category, setCategory] = useState<Category>("all");
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<SortKey>("relevance");
  const [picked, setPicked] = useState<Ext | null>(null);
  const [pickedItem, setPickedItem] = useState<InstalledItem | null>(null);
  const [pickedProvider, setPickedProvider] = useState<string | null>(null);
  const editorLive = category === "all" || category === "editor";
  const [search, setSearch] = useState<SearchState>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const providerState = useProviders(client);
  const providers = providerState.entries;
  const inventory = useInventory(project);
  const total = search.status === "ready" && query.trim() === "" ? search.data.total : null;
  const selected = picked && search.status === "ready" && search.data.items.some(e => e.id === picked.id) ? picked : null;
  return (
    <div className="flex h-full min-h-0 bg-[var(--v2-bg)]">
      <SearchRead key={attempt} query={query} sort={sort} enabled={editorLive} onState={setSearch} />
      <Rail category={category} onCategory={setCategory} openVsxTotal={total} providers={providers} inventory={inventory.data} />
      {editorLive && (
        <>
          <Results onRetry={() => setAttempt(n => n + 1)} query={query} onQuery={setQuery} sort={sort} onSort={setSort} state={search} selectedId={selected?.id ?? null} onSelect={setPicked} />
          <Detail client={client} ext={selected} />
        </>
      )}
      {(category === "mcp" || category === "skills" || category === "plugins") && (
        <InstalledPage kind={category} inventory={inventory} picked={pickedItem} onPick={setPickedItem} />
      )}
      {category === "providers" && (
        <>
          <ProvidersList error={providerState.error} onRetry={providerState.retry} providers={providers} selected={pickedProvider} onSelect={(p: BalanceRow) => setPickedProvider(p.provider)} />
          <ProviderDetail provider={providers?.find(p => p.provider === pickedProvider) ?? null} />
        </>
      )}
    </div>
  );
}

function InstalledPage({ kind, inventory, picked, onPick }: { kind: InventoryKind; inventory: InventoryState; picked: InstalledItem | null; onPick: (x: InstalledItem) => void }) {
  // A row picked on another page, or gone after a re-read, leaves the detail pane empty.
  const current = picked ? itemsOf(inventory.data, kind).find(x => itemKey(x) === itemKey(picked)) ?? null : null;
  return (
    <>
      <InstalledList secondaryAdd={current?.kind === "mcp" && current.item.health === "needs-auth"} key={kind} kind={kind} inventory={inventory} selectedKey={current ? itemKey(current) : null} onSelect={onPick} />
      <InstalledDetail x={current} inventory={inventory} />
    </>
  );
}

function SearchRead({ query, sort, enabled, onState }: { query: string; sort: SortKey; enabled: boolean; onState: (state: SearchState) => void }) {
  const state = useOpenVsxSearch(query, sort, enabled);
  useEffect(() => onState(state), [state, onState]);
  return null;
}
