import { graphemePrefix } from "@t3tools/shared/graphemes";
import { RefreshIcon } from "~/components/ui/refresh-icon";
import { part, plural, T, useGT, Var } from "gt-react";
import { PlusIcon, SearchIcon } from "lucide-react";
import type { ReactNode } from "react";

import { openCommandPalette } from "../../commandPaletteBus";
import { Button } from "../ui/button";
import { PullRequestListGhost } from "./PullRequestGhosts";

function shortQuery(query: string): string {
  return query.length <= 48 ? query : `${graphemePrefix(query, 48).trimEnd()}…`;
}

// An empty list asks for nothing, so it stays a quiet note under the toolbar.
function EmptyNote({
  title,
  description,
  children,
}: {
  title: ReactNode;
  description: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="flex flex-col items-center gap-1 px-4 pt-16 pb-8 text-center">
      <p className="font-medium text-sm">{title}</p>
      <p className="max-w-sm text-muted-foreground text-xs">{description}</p>
      {children ? <div className="mt-3 flex flex-wrap justify-center gap-1">{children}</div> : null}
    </div>
  );
}

export function PullRequestListEmptyState({
  query,
  filtered,
  searching,
  listErrors,
  hasProjects,
  canLoadMore,
  loadingMore,
  refreshing,
  onClearQuery,
  onLoadMore,
  onRefresh,
}: {
  query: string;
  filtered: boolean;
  searching: boolean;
  listErrors: ReadonlyArray<{ readonly message: string }>;
  hasProjects: boolean;
  canLoadMore: boolean;
  loadingMore: boolean;
  refreshing: boolean;
  onClearQuery: () => void;
  onLoadMore: () => void;
  onRefresh: () => void;
}) {
  const gt = useGT();
  const shownQuery = shortQuery(query);
  const loadMoreButton = canLoadMore ? (
    <Button size="sm" variant="ghost-muted" disabled={loadingMore} onClick={onLoadMore}>
      {loadingMore ? gt`Loading...` : gt`Load more pull requests`}
    </Button>
  ) : null;
  if (!hasProjects) {
    return (
      <EmptyNote
        title={<T>No projects in this workspace</T>}
        description={<T>Add a project, and the pull requests from its repository appear here.</T>}
      >
        <Button size="sm" onClick={() => openCommandPalette({ open: "add-project" })}>
          <PlusIcon className="size-3.5" />
          <T>Add project</T>
        </Button>
      </EmptyNote>
    );
  }

  if (searching) {
    return (
      <PullRequestListGhost
        rows={5}
        caption={gt`Searching every host for “${{ query: shownQuery }}”`}
      />
    );
  }

  const listError = listErrors[0];
  const otherErrorCount = listErrors.length - 1;
  const errorDetail =
    listError === undefined || otherErrorCount === 0
      ? listError?.message
      : gt`${{ error: listError.message }} ${plural(
          { count: otherErrorCount },
          {
            one: part`${{ count: otherErrorCount }} more project could not be searched.`,
            other: part`${{ count: otherErrorCount }} more projects could not be searched.`,
          },
        )}`;

  if (query.length > 0) {
    return (
      <EmptyNote
        title={
          listError ? (
            <T>
              Could not finish searching for “<Var>{shownQuery}</Var>”
            </T>
          ) : (
            <T>
              Nothing matches “<Var>{shownQuery}</Var>”
            </T>
          )
        }
        description={
          listError === undefined ? (
            canLoadMore ? (
              <T>
                Nothing loaded so far matches it. Load more pull requests to search older ones, or
                try fewer words.
              </T>
            ) : (
              <T>
                The hosts were searched for it. Try fewer words, or search by number, author or
                branch.
              </T>
            )
          ) : (
            errorDetail
          )
        }
      >
        {loadMoreButton}
        <Button size="sm" variant="ghost-muted" onClick={onClearQuery}>
          <SearchIcon className="size-3.5" />
          <T>Clear search</T>
        </Button>
        <Button size="sm" variant="ghost-muted" disabled={refreshing} onClick={onRefresh}>
          <RefreshIcon size="sm" refreshing={refreshing} />
          {refreshing ? gt`Checking...` : gt`Check again`}
        </Button>
      </EmptyNote>
    );
  }

  return (
    <EmptyNote
      title={
        listError
          ? gt`Could not load pull requests`
          : filtered
            ? gt`Nothing under these filters`
            : gt`No pull requests`
      }
      description={
        errorDetail ??
        (filtered
          ? gt`Widen the state, involvement or project filter to see more.`
          : gt`Pull requests from every project in this workspace appear here.`)
      }
    >
      {loadMoreButton}
      <Button size="sm" variant="ghost-muted" disabled={refreshing} onClick={onRefresh}>
        <RefreshIcon size="sm" refreshing={refreshing} />
        {refreshing ? gt`Checking...` : gt`Check again`}
      </Button>
    </EmptyNote>
  );
}
