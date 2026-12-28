import { createFileRoute } from "@tanstack/react-router";

import { CloudSettingsPanel } from "../components/settings/CloudSettings";

export const Route = createFileRoute("/_chat/settings/cloud")({
  component: CloudSettingsPanel,
});
