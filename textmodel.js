/* On-device AI-text check. The text's language picks a model from the user's
 * list (settings.textModels, see models.js). By default: English -> Fakespot
 * RoBERTa, German -> mmBERT-small.
 *
 * Local models rarely flag human text but miss many texts from current AI
 * models, so scores below a model's threshold are shown as "no evidence",
 * not as "human".
 */
"use strict";

const LANG_NAMES = { en: "English", de: "German", fr: "French", es: "Spanish", it: "Italian", nl: "Dutch", pt: "Portuguese",
  pl: "Polish", sv: "Swedish", da: "Danish", no: "Norwegian", fi: "Finnish", cs: "Czech", tr: "Turkish", ru: "Russian",
  uk: "Ukrainian", ar: "Arabic", zh: "Chinese", ja: "Japanese", ko: "Korean" };
const langName = c => LANG_NAMES[c] || c;

/* Fallback when Firefox's detector is unavailable or unsure. */
const EN_WORDS = new Set(("the and of to a in is that it for on with as are this be was you not but or by at from " +
  "have an they which can if will your i we it's do has more about their there what so would all when").split(" "));
const DE_WORDS = new Set(("der die das und ist nicht ein eine zu den von mit sich des auf für im dem es auch als an " +
  "werden aus er hat dass sie nach wird bei einer um am sind noch wie einem über einen so zum war haben nur oder aber " +
  "vor zur bis mehr durch man sein wurde sei kann ich wir ihr sie können").split(" "));
function wordListLanguage(text) {
  const words = text.toLowerCase().match(/[a-zäöüß']+/g) || [];
  if (words.length < 20) return null;
  const en = words.filter(w => EN_WORDS.has(w)).length / words.length;
  const de = words.filter(w => DE_WORDS.has(w)).length / words.length;
  if (en >= 0.15 && en > de) return "en";
  if (de >= 0.15 && de > en) return "de";
  return null;
}

/** Language code ("en", "de", …) of a text, or null if unclear. */
async function detectTextLanguage(text) {
  try {
    if (typeof browser !== "undefined" && browser.i18n && browser.i18n.detectLanguage) {
      const r = await browser.i18n.detectLanguage(text.slice(0, 4000));
      const top = r && r.languages && r.languages[0];
      if (top && top.language !== "und" && (r.isReliable || top.percentage >= 80))
        return top.language.toLowerCase().split("-")[0];
    }
  } catch (e) { /* fall through */ }
  return wordListLanguage(text);
}

/** Picks the first enabled model whose languages include lang (or "*"). */
function textModelFor(lang) {
  if (!lang) return null;
  return textModelEntries().find(e => e.enabled && e.repo &&
    e.languages.some(l => l === "*" || l.toLowerCase().split("-")[0] === lang)) || null;
}

/** { lang, entry } for a text. */
async function routeText(text) {
  const lang = await detectTextLanguage(text);
  return { lang, entry: textModelFor(lang) };
}

function softmaxT(logits, T = 1) {
  const v = Array.from(logits, x => x / T);
  const m = Math.max(...v);
  const e = v.map(x => Math.exp(x - m));
  const s = e.reduce((a, b) => a + b, 0);
  return e.map(x => x / s);
}

let textQueue = Promise.resolve();

/** Badge result for a text, using the model chosen by routeText(). */
function localTextScore(text, route) {
  const { lang, entry } = route;
  if (!entry) {
    return Promise.resolve({ score: null, source: "none", unchecked: true,
      detail: lang
        ? `No on-device text model is set up for ${langName(lang)}. You can add one in the options under Models.`
        : "The language of this text could not be detected, so it was not checked." });
  }
  const kind = "text:" + entry.id;
  const job = textQueue.then(async () => {
    const { session, assets } = await getModel(kind);
    // Keep line breaks unless the model asks otherwise: some models score differently without them,
    // others (trained on texts without line breaks) take every line break as an AI signal.
    const clean = entry.joinLines ? text.replace(/\s+/g, " ").trim() : text.replace(/[ \t ]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
    const ids = assets.tokenizer.encode(clean).ids;
    const first = ids[0], last = ids[ids.length - 1], body = ids.slice(1, -1);
    const per = Math.max(16, entry.maxTokens - 2);
    const T = assets.calibration ? assets.calibration.temperature : 1;
    const probs = [];
    for (let c = 0; c < 4 && c * per < body.length; c++) {
      const chunk = [first, ...body.slice(c * per, (c + 1) * per), last];
      const out = await session.run(textFeeds(session, chunk));
      const logits = out[session.outputNames[0]].data;
      if (!(entry.humanClass < logits.length))
        throw new Error(`"human" class ${entry.humanClass} does not exist (model has ${logits.length} outputs) — check the model settings`);
      probs.push(1 - softmaxT(logits, T)[entry.humanClass]);
    }
    const score = Math.round(probs.reduce((a, b) => a + b, 0) / probs.length * 100);
    if (!Number.isFinite(score)) throw new Error("the model returned no valid score");
    const which = `${langName(lang)}, ${entry.name || entry.id}`;
    if (score < entry.flagAt) {
      return { score: null, source: "local", rawScore: score,
        detail: `Model score: ${score}% — below the ${entry.flagAt}% needed to show a result (${which}).\n` +
          "A low score does not mean a person wrote it: on-device checks give low scores to many texts from current AI models too." };
    }
    return { score, source: "local",
      detail: `Checked on your device (${which}). Treat it as a hint: ` +
        "on-device checks miss many texts from current AI models, and no check is proof." };
  });
  textQueue = job.catch(() => {});
  return job.catch(e => ({ score: null, source: "error", transient: true, detail: "Text check failed: " + e.message }));
}
