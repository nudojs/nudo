import type { JSX } from "react";
import clsx from "clsx";
import { translate } from "@docusaurus/Translate";
import useDocusaurusContext from "@docusaurus/useDocusaurusContext";

/**
 * Theme override for `@theme/AnnouncementBar/Content`.
 *
 * The stock component injects the raw `themeConfig.announcementBar.content`
 * HTML, which cannot follow the active Docusaurus locale. Render the same
 * content from translations instead so zh-Hans gets a localized banner.
 */
export default function AnnouncementBarContent({
  className,
}: {
  className?: string;
}): JSX.Element {
  const { siteConfig } = useDocusaurusContext();
  const version = String(siteConfig.customFields?.nudojsVersion ?? "");
  const prefix = translate(
    {
      id: "announcement.docsTrack",
      message: "Docs track main · nudojs {version} ·",
    },
    { version },
  );
  const releasesLabel = translate({
    id: "announcement.releases",
    message: "Releases",
  });
  return (
    <div className={clsx("announcement-bar-content", className)}>
      {prefix}{" "}
      <a href={`${siteConfig.baseUrl}docs/releases`}>{releasesLabel}</a>
    </div>
  );
}
