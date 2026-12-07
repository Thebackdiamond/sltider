import { t, LANG } from "./i18n";

test("fills placeholders and falls back to the Swedish text", () => {
  expect(t("Karta över {0}", "Slussen")).toBe(LANG === "en" ? "Map of Slussen" : "Karta över Slussen");
  expect(t("Live")).toBe("Live");
});
