// The about page of the settings view: the application, its data and log folders, its licence and source.

import { Button } from "@sokami/ui-desktop/components/button";
import { RowError } from "@sokami/ui-desktop/composed/row-error";
import { SettingGroup, SettingRow } from "@sokami/ui-desktop/composed/setting-row";
import { useState } from "react";
import type { AboutPageProps } from "../entries.ts";

/** Has no loading and no empty state: the two paths simply appear when they arrive. */
export function AboutPage({
  t,
  appVersion,
  license,
  projectUrl,
  useStore,
  onOpenFolder,
  onOpenProject,
}: AboutPageProps) {
  const paths = useStore((state) => state.paths);
  // Shown until the next click succeeds; gone with the page.
  const [linkFailed, setLinkFailed] = useState(false);
  const openProject = (): void => {
    onOpenProject().then(
      () => setLinkFailed(false),
      () => setLinkFailed(true),
    );
  };
  const path = (value: string | undefined) =>
    value === undefined ? undefined : <span className="font-mono text-code break-all select-text">{value}</span>;
  return (
    <div className="flex flex-col gap-6">
      <SettingGroup>
        <SettingRow title={t("shell.about.appName")} description={t("shell.about.version", { version: appVersion })} />
      </SettingGroup>
      <SettingGroup title={t("shell.about.storageTitle")}>
        <SettingRow title={t("shell.about.dataFolder")} description={path(paths?.data)}>
          <Button variant="outline" size="sm" onClick={() => onOpenFolder("data")}>
            {t("shell.about.openFolder")}
          </Button>
        </SettingRow>
        <SettingRow title={t("shell.about.logsFolder")} description={path(paths?.logs)}>
          <Button variant="outline" size="sm" onClick={() => onOpenFolder("logs")}>
            {t("shell.about.openFolder")}
          </Button>
        </SettingRow>
      </SettingGroup>
      <SettingGroup title={t("shell.about.legalTitle")}>
        <SettingRow title={t("shell.about.license")}>
          <span className="text-muted-foreground">{license}</span>
        </SettingRow>
        {projectUrl === null ? null : (
          <SettingRow
            title={t("shell.about.project")}
            below={linkFailed ? <RowError>{t("shell.about.openLinkFailed")}</RowError> : undefined}
          >
            <Button variant="link" className="h-auto p-0 select-text" onClick={openProject}>
              {projectUrl}
            </Button>
          </SettingRow>
        )}
      </SettingGroup>
    </div>
  );
}
