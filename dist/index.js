/**
 * pi-actors — actor runtime and persistent local tool registry for pi.
 * Zones: composition root, pi agent, actor runtime
 * Owns extension composition and Pi event registration, not domain behavior.
 */
import * as ExtensionRuntime from "./lib/extension-runtime.js";
import * as InspectorCommand from "./lib/inspector-command.js";
import * as Paths from "./lib/paths.js";
import * as SelfPrompt from "./lib/self-prompt.js";
export default function toolRegistryExtension(pi) {
    // 2.0.0: one Run-storage route under the extension tmp root; no legacy fallback.
    const runtime = ExtensionRuntime.createActorExtensionRuntime(pi, Paths.getExtensionTmpDir());
    if (Paths.isRawExtensionCheckout(import.meta.url)) {
        pi.on("resources_discover", async () => runtime.discoverResources(import.meta.url));
    }
    pi.on("session_start", async (event, ctx) => runtime.onSessionStart(ctx, event));
    pi.on("turn_end", (event, ctx) => runtime.onTurnEnd(event, ctx));
    pi.on("input", (_event, ctx) => runtime.onInput(ctx));
    pi.on("agent_start", (_event, ctx) => runtime.onAgentStart(ctx));
    pi.on("message_start", ({ message }, ctx) => {
        if (message.role === "custom" && SelfPrompt.isSelfPromptCustomType(message.customType))
            runtime.onSelfPromptStart(message.details, ctx);
    });
    pi.on("agent_settled", async (event, ctx) => runtime.onAgentSettled(ctx, "aborted" in event ? event.aborted : undefined));
    pi.on("context", async (event, ctx) => ({
        messages: runtime.onContext(event.messages, ctx),
    }));
    pi.on("session_shutdown", async (event, ctx) => runtime.onSessionShutdown(event.reason, ctx));
    pi.on("before_agent_start", async (event, ctx) => runtime.beforeAgentStart(event.systemPrompt, event.systemPromptOptions.skills ?? [], ctx));
    InspectorCommand.registerActorInspectorCommand(pi, ctx => runtime.getDirectRunInspector(ctx));
    runtime.registerCoreTools();
}
