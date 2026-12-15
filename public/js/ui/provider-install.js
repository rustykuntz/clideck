import { installProvider } from "../ws.js";
import { h } from "../util.js";
import { toast } from "./toast.js";

export function providerInstallButton(provider, health, buttonClass) {
  const updating = health.state === "outdated";
  const label = updating ? "Update" : "Install";
  const button = h("button", buttonClass, updating ? "Update" : "Add");
  button.type = "button";
  button.disabled = !health.installCmd && !health.canInstall;
  button.addEventListener("click", () => {
    const name = provider.id === "opencode" ? "OpenCode 1" : provider.label;
    toast.info({
      id: "install", title: label + " " + name, command: health.installCmd,
      body: health.installCmd ? "Run in " + (health.installShell || "your terminal") + " on the CliDeck computer." : "",
      action: health.canInstall && { label, onClick: () => installProvider(provider.id, name) },
      duration: 0,
    });
  });
  return button;
}
