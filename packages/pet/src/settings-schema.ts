import { z } from "zod";
import { getDomain } from "tldts";

/** 24-hour local clock time, "00:00" to "23:59". */
const PET_HH_MM = /^(?:[01]\d|2[0-3]):[0-5]\d$/u;
/** One of Mimi's briefs: on/off and its local time; each field falls back on its own. */
const PET_BRIEF_SLOT = z
  .object({
    enabled: z.boolean().optional().catch(undefined),
    time: z.string().regex(PET_HH_MM).optional().catch(undefined),
  })
  .optional()
  .catch(undefined);

/**
 * A model key as the host stores one (the same contract as a Session's
 * model selection): bounded, trimmed, no control characters. Opaque here;
 * the host decides whether it still names a usable model.
 */
const PET_MODEL_KEY = z
  .string()
  .min(1)
  .max(512)
  .refine((key) => key.trim() === key && !/[\u0000-\u001f\u007f]/u.test(key));

// Preserve an invalid explicit selection as unavailable in parsed settings.
// Null is the settings writer's deletion marker.
const PET_MODEL_SETTING = PET_MODEL_KEY.nullish().catch("");

const petPersonaFields = z
  .object({
    personality: z.string().max(2_000).optional().catch(undefined),
    speakingStyle: z.string().max(2_000).optional().catch(undefined),
    examples: z.string().max(2_000).optional().catch(undefined),
  })
  .optional()
  .catch(undefined);

/** Mimi preferences stored under the existing top-level pet key. */
export const PetSettingsSchema = z
  .object({
    /** Opt-in visibility keyed by canonical runtime ID. Absent entries are off. */
    externalSessions: z
      .object({
        visible: z.record(z.string().regex(/^[a-z][a-z0-9-]{0,62}$/), z.boolean()).default({}),
      })
      .optional(),
    /**
     * Auto-extract durable memories + an event-journal entry from each closed
     * Mimi topic segment. When off, segment closure still archives the model
     * context (so it cannot grow without bound) but writes no journal/memory.
     * Default on.
     */
    memoryAutoExtract: z.boolean().default(true),
    chatModelKey: PET_MODEL_SETTING,
    /**
     * Permission mode for Work Sessions Mimi delegates. "inherit" (the
     * default when absent) follows the owner's default Session mode, with
     * plan downgraded to default; "auto" uses the engine's auto mode
     * (low-risk calls run, the rest fail without asking); "ask" always uses
     * the default mode. An unknown value falls back to inherit.
     */
    delegatedPermissionMode: z.enum(["inherit", "auto", "ask"]).optional().catch(undefined),
    /**
     * Mimi-only presentation and standing preferences. These are injected
     * only into Pet manager turns; ordinary work Sessions continue to use
     * the separate agent.* personalization fields above.
     */
    persona: z
      .object({
        preset: z.enum(["follow-character", "mimi", "shiro", "maki"]).optional().catch(undefined),
        overrides: z
          .object({ mimi: petPersonaFields, shiro: petPersonaFields, maki: petPersonaFields })
          .optional()
          .catch(undefined),
      })
      .optional()
      .catch(undefined),
    personalization: z
      .object({
        responseLanguage: z.string().max(120).optional(),
        userProfile: z.string().max(2_000).optional(),
        communicationStyle: z.string().max(2_000).optional(),
        customInstructions: z.string().max(6_000).optional(),
      })
      .optional(),
    /**
     * How Mimi reaches the owner about work Sessions (desktop notices and
     * IM pushes). Every field is optional and bounded; an out-of-range or
     * malformed value is dropped (the host default applies) instead of
     * invalidating the whole settings file.
     */
    notifications: z
      .object({
        /**
         * Local-time window when only decisions are pushed. `enabled: false`
         * turns it off while keeping the times. A null (which the settings
         * writer treats as "delete this key") resets it to the host default.
         */
        quietHours: z
          .object({
            start: z.string().regex(PET_HH_MM),
            end: z.string().regex(PET_HH_MM),
            enabled: z.boolean().optional(),
          })
          .optional()
          .catch(undefined),
        /** Ordinary IM pushes per local clock hour (resets on the hour). */
        maxPerHour: z.number().int().min(1).max(60).optional().catch(undefined),
        /** Decision (P0) IM pushes per local clock hour (resets on the hour). */
        maxP0PerHour: z.number().int().min(1).max(120).optional().catch(undefined),
        /** Seconds a burst of notices is merged into one digest. */
        mergeWindowSec: z.number().int().min(0).max(3_600).optional().catch(undefined),
        /** Seconds of system idle after which the owner counts as away. */
        presenceIdleSec: z.number().int().min(30).max(1_800).optional().catch(undefined),
        /** User-owned DNS domains and their subdomains for explicitly opened notice links. */
        openHosts: z
          .array(
            z
              .hostname()
              .refine(
                (domain) =>
                  domain.includes(".") &&
                  !domain.endsWith(".") &&
                  Boolean(getDomain(domain, { allowPrivateDomains: true })),
              ),
          )
          .max(32)
          .optional()
          .catch(undefined),
        /** Where a desktop-started delegation's result goes when no rule names a channel. */
        delegatedFromDesktop: z.enum(["auto", "desktop"]).optional().catch(undefined),
        /** Morning brief and evening wrap-up (system rules; both off by default). */
        briefs: z
          .object({ morning: PET_BRIEF_SLOT, evening: PET_BRIEF_SLOT })
          .optional()
          .catch(undefined),
        /** Mimi's heartbeat: checks for new facts every 30 min within active hours (off by default). */
        heartbeat: z
          .object({
            enabled: z.boolean().optional().catch(undefined),
            activeHours: z
              .object({ start: z.string().regex(PET_HH_MM), end: z.string().regex(PET_HH_MM) })
              .optional()
              .catch(undefined),
          })
          .optional()
          .catch(undefined),
        /** Fixed local times ("HH:MM", at most six) the digest is sent at; absent: as soon as allowed. */
        digestSlots: z.array(z.string().regex(PET_HH_MM)).max(6).optional().catch(undefined),
        /**
         * Temporary snooze (epoch ms): until then only decisions are pushed;
         * the rest waits for the digest. Past instants simply stop applying.
         */
        snoozeUntil: z.number().int().positive().optional().catch(undefined),
      })
      .optional()
      .catch(undefined),
    /**
     * Mimi's workbench Focus. `organize` is the daily organize: off until the
     * owner switches it on; then Mimi organizes at `time` (owner-local) the
     * same way the 「整理」 button does. `modelKey` is the model every Focus
     * organize asks, by hand or on schedule, and every week report; absent
     * follows Mimi's model.
     * Each field falls back on its own.
     */
    focus: z
      .object({
        organize: z
          .object({
            enabled: z.boolean().optional().catch(undefined),
            time: z.string().regex(PET_HH_MM).optional().catch(undefined),
            modelKey: PET_MODEL_SETTING,
          })
          .optional()
          .catch(undefined),
      })
      .optional()
      .catch(undefined),
  })
  .prefault({});

export const PetNotificationSettingsSchema = PetSettingsSchema.unwrap().shape.notifications;
