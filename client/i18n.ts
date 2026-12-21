import { defineTranslations, useTranslation } from "@getpaseo/plugin/client";
import en from "./locales/en";
import ko from "./locales/ko";
import ja from "./locales/ja";
import zh from "./locales/zh-CN";

type Catalog = Record<keyof typeof en, string>;
export const messages = defineTranslations({
  resources: { en, ko: ko satisfies Catalog, ja: ja satisfies Catalog, "zh-CN": zh satisfies Catalog },
});
export const useMessages = () => useTranslation(messages);
export type Translate = ReturnType<typeof useMessages>["t"];
export function modelCopy(t: Translate, model: "nano" | "2b") {
  return model === "nano" ? [t("namenano"), t("descNano")] : [t("name2b"), t("desc2b")];
}
