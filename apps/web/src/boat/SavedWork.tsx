import { useAtomValue } from "@effect/atom-react";
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  MAX_STORED_FILE_WORK_BYTES,
  type BoatThreadCopy,
  type BoatReadWorkChunk,
} from "@t3tools/contracts/boat/threadCopy";
import { storedFile, fileSource } from "@t3tools/client-runtime/boat/thread-copies";
import * as Atom from "effect/reactivity/Atom";
import { useGT } from "gt-react";
import { useState } from "react";

import { Popover, PopoverPopup, PopoverTrigger } from "../components/ui/popover";
import { InlineButton } from "../components/ui/button";
import { base64Bytes } from "../lib/base64";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { boatEnvironment } from "../state/boat";
import { serverEnvironment } from "../state/server";
import { threadKeptByAtom, threadSends } from "./threadSends";

type Kind = NonNullable<BoatReadWorkChunk["kind"]>;
async function download(host: EnvironmentId, copy: BoatThreadCopy, kind: Kind, readKind: Kind) {
  const { environmentId, threadId } = copy;
  const file = storedFile(copy, kind);
  if (!file) return false;
  const { savedAt } = file;
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  const hash = sha256.create();
  let checksum = file.sha256;
  let length: number | undefined;
  let offset = 0;
  do {
    const read = await runAtomCommand(
      appAtomRegistry,
      boatEnvironment.readWorkChunk,
      {
        environmentId: host,
        input: {
          environmentId,
          threadId,
          kind: readKind,
          savedAt,
          offset,
          ...(checksum && { sha256: checksum }),
        },
      },
      { reportFailure: false },
    );
    if (read._tag === "Failure") return false;
    const { bytes, sha256: expected, data } = read.value;
    length ??= bytes;
    checksum ??= expected;
    if (bytes !== length || bytes > MAX_STORED_FILE_WORK_BYTES || expected !== checksum)
      return false;
    const chunk = base64Bytes(data);
    if (!chunk.length || offset + chunk.length > bytes) return false;
    chunks.push(chunk);
    hash.update(chunk);
    offset += chunk.length;
  } while (offset < length);
  if (bytesToHex(hash.digest()) !== checksum) return false;
  const url = URL.createObjectURL(new Blob(chunks, { type: "application/octet-stream" }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = kind === "previousConversation" ? "cloud-history.ndjson" : "cloud-work.bundle";
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 0);
  return true;
}

const downloadHostsAtom = Atom.family((id: EnvironmentId) =>
  Atom.make((get) => {
    const preferred = get(threadSends.copyAtom(id))?.hostId;
    return get(threadKeptByAtom(id))
      .filter(
        ({ hostId }) =>
          get(serverEnvironment.configValueAtom(hostId))?.environment.capabilities
            .boatThreadStorage && get(boatEnvironment.readWorkChunk.permissionAtom(hostId)),
      )
      .sort((a, b) => Number(b.hostId === preferred) - Number(a.hostId === preferred));
  }),
);

function Download({ copy, kind }: { readonly copy: BoatThreadCopy; readonly kind: Kind }) {
  const gt = useGT();
  const [state, setState] = useState<"idle" | "busy" | "failed">("idle");
  const candidates = useAtomValue(downloadHostsAtom(copy.environmentId));
  const host = fileSource(candidates, copy, kind);
  const save = async () => {
    if (!host) return;
    setState("busy");
    const ok = await download(host.hostId, copy, kind, host.kind).catch(() => false);
    setState(ok ? "idle" : "failed");
  };
  return (
    <InlineButton disabled={!host || state === "busy"} onClick={() => void save()}>
      {state === "busy"
        ? gt`Downloading…`
        : state === "failed"
          ? gt`Retry`
          : kind === "previousConversation"
            ? gt`Download earlier conversation`
            : kind === "previousWork"
              ? gt`Download earlier bundle`
              : gt`Download Git bundle`}
    </InlineButton>
  );
}

export function RecoveryDetails({ copy }: { readonly copy: BoatThreadCopy }) {
  const gt = useGT();
  const { work, previousConversation, previousWork, diskKeptUntil } = copy;
  const standalone = copy.source === "files" || copy.source === "empty";
  const incomplete =
    copy.isReadable === false ||
    copy.freshness !== "current" ||
    copy.missing.includes("earlier-turns") ||
    work.state !== "saved" ||
    work.leftOut.some((entry) => entry.reason !== "ignored") ||
    !!work.folderRepositories?.length ||
    work.savedAt !== copy.savedAt;
  return (
    <div className="flex flex-col items-start gap-1 text-xs">
      {incomplete ? (
        <p className="text-warning-foreground">
          {work.state === "too-large"
            ? gt`The latest work was too large to save.`
            : work.savedAt
              ? gt`This copy may lack newer work or earlier messages.`
              : gt`No work bundle was saved.`}
        </p>
      ) : null}
      <span>
        {gt`Conversation`} · {new Date(copy.savedAt).toLocaleString()}
      </span>
      {diskKeptUntil && copy.disk === "kept" ? (
        <span>
          {gt`Cloud disk retention ends`} · {new Date(diskKeptUntil).toLocaleString()}
        </span>
      ) : null}
      {work.savedAt ? (
        <span>
          <Download copy={copy} kind="work" /> · {new Date(work.savedAt).toLocaleString()}
        </span>
      ) : null}
      {previousWork ? (
        <span>
          <Download copy={copy} kind="previousWork" /> ·{" "}
          {new Date(previousWork.savedAt).toLocaleString()}
        </span>
      ) : null}
      {previousConversation ? (
        <span>
          <Download copy={copy} kind="previousConversation" /> ·{" "}
          {new Date(previousConversation.savedAt).toLocaleString()}
        </span>
      ) : null}
      {work.savedAt || previousWork ? (
        <>
          <p>
            {standalone
              ? gt`Restore in an empty Git repository.`
              : gt`Restore in a checkout with the original base commits.`}
          </p>
          <code className="wrap-anywhere select-all" dir="ltr">
            {'git fetch ./cloud-work.bundle "refs/t3code/boat/*:'}
            <wbr />
            {'refs/heads/recovered/*"'}
          </code>
        </>
      ) : null}
    </div>
  );
}

export function SavedWork({ copy }: { readonly copy: BoatThreadCopy }) {
  const gt = useGT();
  return (
    <Popover>
      <PopoverTrigger render={<InlineButton />}>{gt`Recovery`}</PopoverTrigger>
      <PopoverPopup align="end" side="top" width="md" aria-label={gt`Recovery`}>
        <RecoveryDetails copy={copy} />
      </PopoverPopup>
    </Popover>
  );
}
