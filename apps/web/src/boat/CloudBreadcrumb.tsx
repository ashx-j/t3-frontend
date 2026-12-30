import { useAtomValue } from "@effect/atom-react";
import { sentLocalWorkText } from "@t3tools/client-runtime/boat/local-work";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react";
import { CloudIcon } from "lucide-react";

import { Button } from "../components/ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../components/ui/popover";
import {
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
  WorkspaceBreadcrumbText,
} from "../components/WorkspaceBreadcrumb";
import { SentLocalWork } from "./CloudLocalWork";
import { threadSends } from "./threadSends";

/** Says in a thread's header that the thread runs on a VM, and what came along from the user's machine. */
export function CloudBreadcrumb({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const send = useAtomValue(threadSends.sendAtom(environmentId), (entry) => entry?.send);
  const localWork = send?.localWork ?? null;
  const isMove = send?.original !== undefined;
  const label = (
    <>
      <CloudIcon aria-hidden className="size-3.5" />
      <WorkspaceBreadcrumbText>{gt`Cloud`}</WorkspaceBreadcrumbText>
    </>
  );
  return (
    <>
      <WorkspaceBreadcrumbSeparator>
        <WorkspaceBreadcrumbText>/</WorkspaceBreadcrumbText>
      </WorkspaceBreadcrumbSeparator>
      <WorkspaceBreadcrumbItem className="shrink-0 gap-1.5 text-muted-foreground">
        {localWork === null || sentLocalWorkText(localWork, isMove) === null ? (
          label
        ) : (
          <Popover>
            <PopoverTrigger render={<Button size="xs" variant="ghost-muted" />}>
              {label}
            </PopoverTrigger>
            <PopoverPopup align="start" width="md" aria-label={gt`Local work`}>
              <SentLocalWork work={localWork} isMove={isMove} />
            </PopoverPopup>
          </Popover>
        )}
      </WorkspaceBreadcrumbItem>
    </>
  );
}
