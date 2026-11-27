import React from 'react';
import styles from './styles.module.css';

export interface ProviderMetaProps {
  /** Official website URL */
  website?: string;
  /** Display text for the website link (defaults to hostname) */
  websiteLabel?: string;
  /** Credential type, e.g., "API Key" / "AppID + SecretKey" / "No credentials required" */
  credentials?: string;
  /** Free tier allowance, e.g., "5 hours/month" / "None" / "Completely free" */
  freeTier?: string;
  /** Billing model, e.g., "Per transcription minute" / "Per token" */
  pricing?: string;
  /** Recommended use cases */
  bestFor?: string;
  /** Whether it runs locally offline */
  offline?: boolean;
}

function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

/**
 * Metadata card displayed at the top of provider configuration guide pages.
 * Globally registered in src/theme/MDXComponents.tsx and ready to use in docs:
 * <ProviderMeta website="..." credentials="..." freeTier="..." pricing="..." bestFor="..." />
 */
export default function ProviderMeta({
  website,
  websiteLabel,
  credentials,
  freeTier,
  pricing,
  bestFor,
  offline,
}: ProviderMetaProps): React.ReactElement {
  const rows: Array<{ label: string; content: React.ReactNode }> = [];

  if (website) {
    rows.push({
      label: 'Website',
      content: (
        <a href={website} target="_blank" rel="noopener noreferrer">
          {websiteLabel ?? hostnameOf(website)}
        </a>
      ),
    });
  }
  if (credentials) {
    rows.push({ label: 'Credentials', content: credentials });
  }
  if (freeTier) {
    rows.push({
      label: 'Free Tier',
      content: <span className={styles.freeTier}>{freeTier}</span>,
    });
  }
  if (pricing) {
    rows.push({ label: 'Pricing', content: pricing });
  }
  if (bestFor) {
    rows.push({ label: 'Best For', content: bestFor });
  }

  return (
    <div className={styles.card}>
      {offline !== undefined && (
        <span
          className={`ss-pill ${offline ? 'ss-pill--green' : 'ss-pill--amber'} ${styles.badge}`}
        >
          {offline ? 'Local Offline · Data stays on device' : 'Online Service · Data sent to third party'}
        </span>
      )}
      <dl className={styles.grid}>
        {rows.map((row) => (
          <div key={row.label} className={styles.item}>
            <dt className={styles.label}>{row.label}</dt>
            <dd className={styles.value}>{row.content}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
