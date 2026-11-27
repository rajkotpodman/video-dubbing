import React from 'react';
import useDocusaurusContext from '@docusaurus/useDocusaurusContext';
import Tabs from '@theme/Tabs';
import TabItem from '@theme/TabItem';
import CodeBlock from '@theme/CodeBlock';

const GITHUB_RELEASE_BASE =
  'https://github.com/rajkotpodman/video-dubbing/releases/download';

interface DownloadCardProps {
  title: string;
  description: string;
  downloadUrl: string;
  buttonText: string;
}

function DownloadCard({
  title,
  description,
  downloadUrl,
  buttonText,
}: DownloadCardProps) {
  return (
    <div className="col col--6" style={{ marginBottom: '1rem' }}>
      <div className="card">
        <div className="card__header">
          <h3>{title}</h3>
        </div>
        <div className="card__body">
          <p>{description}</p>
        </div>
        <div className="card__footer">
          <a
            href={downloadUrl}
            className="button button--primary button--block"
          >
            {buttonText}
          </a>
        </div>
      </div>
    </div>
  );
}

/**
 * Starting from v3.x, installers are no longer split by CUDA version: GPU acceleration packages are downloaded on demand inside the app after installation.
 * Naming matches GitHub Release artifacts:
 *   Video-Dubbing_Windows_<v>_x64.exe / Video-Dubbing_Mac_<v>_<arch>.dmg /
 *   Video-Dubbing_Linux_<v>_amd64.deb / Video-Dubbing_Linux_<v>_x86_64.AppImage
 */
export default function DownloadCards(): JSX.Element {
  const { siteConfig } = useDocusaurusContext();
  const version = siteConfig.customFields?.appVersion as string;

  return (
    <div
      className="download-section"
      style={{ marginTop: '24px', marginBottom: '24px' }}
    >
      <Tabs groupId="os-choice" queryString="os">
        <TabItem value="windows" label="Windows" default>
          <div className="row">
            <DownloadCard
              title="Windows (x64)"
              description="For 64-bit Windows 10/11. Uses CUDA for NVIDIA GPUs and Vulkan for AMD/Intel GPUs; acceleration packages are downloaded on demand inside the app after installation, with no CUDA Toolkit pre-installation required."
              downloadUrl={`${GITHUB_RELEASE_BASE}/v${version}/Video-Dubbing_Windows_${version}_x64.exe`}
              buttonText={`Download v${version} (EXE)`}
            />
          </div>
        </TabItem>

        <TabItem value="macos" label="macOS">
          <div className="row">
            <DownloadCard
              title="Mac (Apple Silicon)"
              description="For Apple Silicon (M-series) Macs, with Core ML / Metal hardware acceleration enabled automatically."
              downloadUrl={`${GITHUB_RELEASE_BASE}/v${version}/Video-Dubbing_Mac_${version}_arm64.dmg`}
              buttonText={`Download v${version} (DMG)`}
            />
            <DownloadCard
              title="Mac (Intel)"
              description="For Intel-based Macs. Runs on CPU only; GPU acceleration is not supported."
              downloadUrl={`${GITHUB_RELEASE_BASE}/v${version}/Video-Dubbing_Mac_${version}_x64.dmg`}
              buttonText={`Download v${version} (DMG)`}
            />
          </div>
          <p>
            macOS users are recommended to install via Homebrew, which automatically matches your chip architecture and makes upgrades easier:
          </p>
          <CodeBlock language="bash">
            {`brew tap rajkotpodman/tap          # Only needed once
brew install --cask video-dubbing # Install
brew upgrade --cask video-dubbing # Upgrade`}
          </CodeBlock>
        </TabItem>

        <TabItem value="linux" label="Linux">
          <div className="row">
            <DownloadCard
              title="Linux (deb)"
              description="For Debian / Ubuntu-based distributions (x64). GPU acceleration packages are downloaded on demand inside the app."
              downloadUrl={`${GITHUB_RELEASE_BASE}/v${version}/Video-Dubbing_Linux_${version}_amd64.deb`}
              buttonText={`Download v${version} (DEB)`}
            />
            <DownloadCard
              title="Linux (AppImage)"
              description="For any mainstream Linux distribution (x64); runs directly without installation."
              downloadUrl={`${GITHUB_RELEASE_BASE}/v${version}/Video-Dubbing_Linux_${version}_x86_64.AppImage`}
              buttonText={`Download v${version} (AppImage)`}
            />
          </div>
        </TabItem>
      </Tabs>
    </div>
  );
}
