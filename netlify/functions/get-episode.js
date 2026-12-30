import { getStore } from "@netlify/blobs";

const unlocksStore = getStore("alfredplay-unlocks");
const unlockKey = `${userEmail.toLowerCase().trim()}:${seriesId}`;
const unlockRecord = await unlocksStore.get(unlockKey, { type: "json" });
const expiresAt = unlockRecord?.expiresAt || ACTIVE_UNLOCKS[unlockKey];
