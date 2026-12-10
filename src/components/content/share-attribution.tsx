"use client";

import React from 'react';
import Link from 'next/link';
import { Share2, Tent } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { buildPostPath } from '@/lib/utils/slugify';
import { profilePath } from '@/lib/utils/paths';
import { useTimeSince } from '@/hooks/use-time-since';
import type { SharedToTribe, SourceTribeInfo } from '@/lib/types';

interface ShareAttributionProps {
  sharedByName?: string;
  sharedById?: string;
  sharedAt?: Date;
  sourceTribe?: SourceTribeInfo;
  sourcePostId?: string;
  sourceSlug?: string;
  caption?: string;
  className?: string;
}

/**
 * "Shared by X from Tribe · 2h" line for a share row. The source tribe's name
 * is only present when the viewer may learn it (public, listed, or member);
 * the link to the original only renders when the viewer can open it.
 */
export function ShareAttribution({
  sharedByName, sharedById, sharedAt, sourceTribe, sourcePostId, sourceSlug, caption, className,
}: ShareAttributionProps) {
  const sharedTime = useTimeSince(sharedAt ?? new Date());
  const tribeName = sourceTribe?.name ?? 'a private tribe';
  const canOpenSource = !!sourceTribe && (sourceTribe.isPublic || sourceTribe.viewerIsMember) && !!sourcePostId;
  const sourceHref = canOpenSource ? buildPostPath(sourcePostId!, sourceSlug, sourceTribe?.slug) : null;

  return (
    <div className={className} data-testid="share-attribution">
      <p className="text-xs text-muted-foreground flex items-center gap-1 flex-wrap">
        <Share2 className="h-3 w-3 shrink-0" />
        <span>
          Shared by{' '}
          {sharedById ? (
            <Link href={profilePath(sharedById)} className="font-medium text-foreground hover:underline">{sharedByName ?? 'someone'}</Link>
          ) : (
            <span className="font-medium text-foreground">{sharedByName ?? 'someone'}</span>
          )}
          {' '}from{' '}
          {sourceHref ? (
            <Link href={sourceHref} className="font-medium text-primary hover:underline">{tribeName}</Link>
          ) : (
            <span className="font-medium">{tribeName}</span>
          )}
          {sharedAt && <span className="opacity-70"> · {sharedTime}</span>}
        </span>
      </p>
      {caption && (
        <p className="text-sm mt-1 italic text-foreground/90" data-testid="share-caption">{caption}</p>
      )}
    </div>
  );
}

interface SharedToChipProps {
  sharedToTribes?: SharedToTribe[];
  className?: string;
}

/** "Also in A, B" chip on a source post, listing the viewer's tribes that hold a share. */
export function SharedToChip({ sharedToTribes, className }: SharedToChipProps) {
  if (!sharedToTribes || sharedToTribes.length === 0) return null;
  return (
    <div className={className} data-testid="shared-to-chip">
      <Badge variant="outline" className="text-[10px] gap-1 h-5 px-1.5 font-normal">
        <Tent className="h-2.5 w-2.5" />
        Also in{' '}
        {sharedToTribes.map((s, i) => (
          <React.Fragment key={s.shareId}>
            {i > 0 && ', '}
            <Link href={buildPostPath(s.shareId, s.shareSlug, s.tribeSlug)} className="font-medium hover:underline">{s.tribeName}</Link>
          </React.Fragment>
        ))}
      </Badge>
    </div>
  );
}
