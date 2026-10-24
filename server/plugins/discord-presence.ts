import { Client, Events } from "discord.js";
import { definePlugin } from "nitro";
import { readStore } from "../utils/store";

export default definePlugin((nitroApp) => {
  let client: Client | undefined;
  let activeToken = "";
  let stopped = false;
  let syncing = false;

  async function syncPresence() {
    if (stopped || syncing) return;
    syncing = true;
    try {
      const store = await readStore();
      if (stopped) return;
      const token = store.config?.discordBotToken?.trim() ?? "";
      if (client && token === activeToken) return;

      const previous = client;
      client = undefined;
      activeToken = "";
      await previous?.destroy();
      if (!token || stopped) return;

      // Commands still arrive over HTTP; no Gateway event intents are needed.
      const next = new Client({
        intents: [],
        presence: { status: "online" },
      });
      client = next;
      activeToken = token;
      next.on(Events.ClientReady, () => {
        console.info("ReelRelay Discord Gateway connected; bot is online.");
      });
      next.on(Events.Error, () => {
        console.error("ReelRelay Discord Gateway error. Check the bot token and outbound connectivity.");
      });
      next.on(Events.ShardError, () => {
        console.error("ReelRelay Discord Gateway connection interrupted; reconnecting automatically.");
      });
      next.on(Events.ShardReconnecting, () => {
        console.info("ReelRelay Discord Gateway reconnecting.");
      });
      next.on(Events.ShardResume, () => {
        console.info("ReelRelay Discord Gateway session resumed.");
      });

      void next.login(token).catch(async () => {
        if (client !== next) return;
        client = undefined;
        activeToken = "";
        await next.destroy();
        if (!stopped) {
          console.error("ReelRelay Discord Gateway login failed. Verify the saved bot token; retrying in 30 seconds.");
        }
      });
    } catch {
      console.error("ReelRelay could not initialize Discord presence; retrying in 30 seconds.");
    } finally {
      syncing = false;
    }
  }

  void syncPresence();
  const timer = setInterval(() => { void syncPresence(); }, 30_000);
  timer.unref();

  nitroApp.hooks.hook("close", async () => {
    stopped = true;
    clearInterval(timer);
    const previous = client;
    client = undefined;
    activeToken = "";
    await previous?.destroy();
  });
});
