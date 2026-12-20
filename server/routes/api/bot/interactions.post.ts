import { defineHandler } from "nitro";
import { createError, getRequestHeaders, readRawBody } from "nitro/h3";
import { editInteractionResponse, postMediaReport, verifyDiscordRequest } from "../../../utils/discord";
import { createSeerrRequest, getSeerrMediaDetails, searchSeerr } from "../../../utils/seerr";
import { readStore, writeStore, type ReelRelayConfig } from "../../../utils/store";

const response = (data: Record<string, unknown>, type = 4) => ({ type, data });
const reportModalId = "reelrelay_report";
const reportIssueLimit = 500;
const reportTitleLimit = 200;
const reportModal = {
  custom_id: reportModalId,
  title: "Report a media issue",
  components: [
    {
      type: 18,
      label: "Movie/Series name",
      component: { type: 4, custom_id: "title", style: 1, required: true, max_length: reportTitleLimit },
    },
    {
      type: 18,
      label: "Resolution",
      component: {
        type: 3,
        custom_id: "resolution",
        required: true,
        options: [{ label: "1080", value: "1080" }, { label: "4K", value: "4K" }],
      },
    },
    {
      type: 18,
      label: "Issue",
      description: "Describe the problem in 500 characters or fewer.",
      component: { type: 4, custom_id: "issue", style: 2, required: true, max_length: reportIssueLimit },
    },
  ],
};

function posterUrl(path?: string) {
  return path ? `https://image.tmdb.org/t/p/w500${path}` : undefined;
}

function isAlreadyAvailable(status?: number | string) {
  return Number(status) === 5 || String(status).toLowerCase() === "available";
}

async function prepareRequest(
  config: ReelRelayConfig,
  interaction: any,
  rawValue: string,
  mediaType?: "movie" | "tv",
  is4k = false,
) {
  try {
    const encoded = rawValue.match(/^(movie|tv):(\d+):(.+)$/);
    let picked: { id: number; mediaType: "movie" | "tv"; title: string } | undefined;
    if (encoded) {
      picked = { mediaType: encoded[1] as "movie" | "tv", id: Number(encoded[2]), title: encoded[3] };
    } else {
      picked = (await searchSeerr(config, rawValue, mediaType))[0];
    }

    if (!picked) {
      await editInteractionResponse(
        config.discordApplicationId,
        interaction.token,
        `I couldn't find **${rawValue}**. Try a more specific title.`,
      );
      return;
    }

    const details = await getSeerrMediaDetails(config, picked.mediaType, picked.id).catch(() => null);
    const title = details?.title ?? details?.name ?? picked.title;
    const availability = is4k ? details?.mediaInfo?.status4k : details?.mediaInfo?.status;
    if (isAlreadyAvailable(availability)) {
      await editInteractionResponse(
        config.discordApplicationId,
        interaction.token,
        is4k ? "This Item is already available in 4K" : "This Item is already available",
        posterUrl(details?.posterPath),
      );
      return;
    }
    await editInteractionResponse(
      config.discordApplicationId,
      interaction.token,
      `Request **${title}**${is4k ? " in 4K" : ""}? Nothing will be sent to Seerr until you confirm.`,
      posterUrl(details?.posterPath),
      [{
        type: 1,
        components: [{
          type: 2,
          style: 3,
          label: is4k ? "Confirm 4K request" : "Confirm request",
          custom_id: `reelrelay_confirm:${is4k ? "4k:" : ""}${picked.mediaType}:${picked.id}`,
        }],
      }],
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    await editInteractionResponse(
      config.discordApplicationId,
      interaction.token,
      `I couldn't prepare that request: ${message}`,
    );
  }
}

async function submitConfirmedRequest(
  config: ReelRelayConfig,
  interaction: any,
  mediaType: "movie" | "tv",
  mediaId: number,
  is4k: boolean,
) {
  try {
    const details = await getSeerrMediaDetails(config, mediaType, mediaId);
    const availability = is4k ? details.mediaInfo?.status4k : details.mediaInfo?.status;
    if (isAlreadyAvailable(availability)) {
      await editInteractionResponse(
        config.discordApplicationId,
        interaction.token,
        is4k ? "This Item is already available in 4K" : "This Item is already available",
        posterUrl(details.posterPath),
      );
      return;
    }
    const created = await createSeerrRequest(config, mediaId, mediaType, is4k);
    const title = details.title ?? details.name ?? `${mediaType === "movie" ? "Movie" : "TV series"} #${mediaId}`;
    const store = await readStore();
    store.requests.push({
      id: crypto.randomUUID(),
      seerrRequestId: created.id,
      mediaId,
      mediaType,
      is4k,
      title,
      posterPath: details.posterPath,
      userId: interaction.member?.user?.id ?? interaction.user?.id,
      channelId: interaction.channel_id,
      createdAt: new Date().toISOString(),
      status: "pending",
      notificationStatus: "pending",
      notificationAttempts: 0,
    });
    await writeStore(store);
    await editInteractionResponse(
      config.discordApplicationId,
      interaction.token,
      `🍿 **${title}**${is4k ? " in 4K" : ""} has been requested! I'll ping you here when it's ready.`,
      posterUrl(details.posterPath),
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    try {
      await editInteractionResponse(
        config.discordApplicationId,
        interaction.token,
        `I couldn't place that request: ${message}`,
      );
    } catch (replyError) {
      console.error("ReelRelay could not complete the Discord interaction", replyError);
    }
  }
}

async function submitReport(
  config: ReelRelayConfig,
  token: string,
  reporterId: string,
  title: string,
  resolution: "1080" | "4K",
  issue: string,
) {
  let confirmation = "Your report was posted. Thank you!";
  try {
    await postMediaReport(config, reporterId, title, resolution, issue);
  } catch (error) {
    console.error("ReelRelay could not post the Discord report", error);
    confirmation = "I couldn't post your report. Please try again or contact a server admin.";
  }

  try {
    await editInteractionResponse(config.discordApplicationId, token, confirmation);
  } catch (error) {
    console.error("ReelRelay could not complete the Discord report interaction", error);
  }
}

export default defineHandler(async (event) => {
  const store = await readStore();
  if (!store.config) throw createError({ statusCode: 503, statusMessage: "ReelRelay is not configured." });

  const headers = getRequestHeaders(event);
  const raw = await readRawBody(event) ?? "";
  if (!verifyDiscordRequest(
    store.config.discordPublicKey,
    headers["x-signature-ed25519"] ?? "",
    headers["x-signature-timestamp"] ?? "",
    raw,
  )) throw createError({ statusCode: 401, statusMessage: "Invalid Discord signature." });

  const interaction = JSON.parse(raw);
  if (interaction.type === 1) return { type: 1 };

  if (interaction.type === 3) {
    const confirmation = String(interaction.data?.custom_id ?? "")
      .match(/^reelrelay_confirm:(?:(4k):)?(movie|tv):(\d+)$/);
    if (!confirmation) return response({ content: "That action is no longer available.", flags: 64 });
    void submitConfirmedRequest(
      store.config,
      interaction,
      confirmation[2] as "movie" | "tv",
      Number(confirmation[3]),
      confirmation[1] === "4k",
    );
    return response({ content: "Submitting request…", components: [] }, 7);
  }

  if (interaction.type === 5 && interaction.data?.custom_id === reportModalId) {
    const labels: { component?: { custom_id: string; value?: string; values?: string[] } }[] = interaction.data.components;
    const title = labels.find(({ component }) => component?.custom_id === "title")?.component?.value ?? "";
    const resolution = labels.find(({ component }) => component?.custom_id === "resolution")?.component?.values?.[0];
    const issue = labels.find(({ component }) => component?.custom_id === "issue")?.component?.value ?? "";

    if (!title.trim() || title.length > reportTitleLimit || (resolution !== "1080" && resolution !== "4K")) {
      return response({ content: "Enter the movie or series name and select 1080 or 4K.", flags: 64 });
    }
    if (!issue.trim() || issue.length > reportIssueLimit) {
      return response({ content: `Describe the issue in 1–${reportIssueLimit} characters.`, flags: 64 });
    }

    const reporterId = interaction.member?.user?.id ?? interaction.user.id;
    event.waitUntil(submitReport(store.config, interaction.token, reporterId, title.trim(), resolution, issue.trim()));
    return response({ flags: 64 }, 5);
  }

  const options = interaction.data?.options ?? [];
  const titleOption = options.find((item: any) => item.name === "title");
  const typeOption = options.find((item: any) => item.name === "type");
  const mediaType = typeOption?.value as "movie" | "tv" | undefined;

  if (interaction.type === 4) {
    const query = String(titleOption?.value ?? "").trim();
    if (query.length < 2) return response({ choices: [] }, 8);
    try {
      const results = await searchSeerr(store.config, query, mediaType);
      return response({ choices: results.map((item) => ({
        name: `${item.title}${item.year ? ` (${item.year})` : ""} · ${item.mediaType === "movie" ? "Movie" : "TV"}`.slice(0, 100),
        value: `${item.mediaType}:${item.id}:${item.title}`.slice(0, 100),
      })) }, 8);
    } catch {
      return response({ choices: [] }, 8);
    }
  }

  const commandName = interaction.data?.name;
  if (interaction.type !== 2) {
    return response({ content: "That command is not supported.", flags: 64 });
  }

  if (commandName === "seerrreport") return response(reportModal, 9);

  if (commandName !== "seerr" && commandName !== "seerr4k") {
    return response({ content: "That command is not supported.", flags: 64 });
  }

  const rawValue = String(titleOption?.value ?? "");
  void prepareRequest(store.config, interaction, rawValue, mediaType, commandName === "seerr4k");
  return response({ flags: 64 }, 5);
});
