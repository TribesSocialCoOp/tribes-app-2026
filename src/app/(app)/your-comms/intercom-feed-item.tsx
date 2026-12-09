"use client";

import React, { useState, useRef, useCallback } from 'react';
import { useOptimisticVibes } from '@/hooks/use-optimistic-vibes';
import { useCollapsedState } from '@/hooks/use-collapsed-state';
import { useIsMobile } from '@/hooks/use-mobile';
import { useDoubleTap } from '@/hooks/use-double-tap';
import { useRouter } from 'next/navigation';
import { triggerHaptic } from '@/lib/capacitor/haptics';
import { ImpactStyle } from '@capacitor/haptics';
import Link from 'next/link';
import { profilePath } from '@/lib/utils/paths';
import Image from 'next/image';
import { VibePicker } from '@/components/ui/vibe-picker';
import { useTimeSince } from '@/hooks/use-time-since';
import { Card, CardContent, CardDescription, CardHeader, CardTitle, CardFooter } from "@/components/ui/card";
import { UserAvatar } from "@/components/ui/user-avatar";
import { Button } from '@/components/ui/button';
import {
  ResponsiveMenu,
  ResponsiveMenuContent,
  ResponsiveMenuItem,
  ResponsiveMenuSeparator,
  ResponsiveMenuTrigger,
} from "@/components/ui/responsive-menu";
import { MessageSquareText, Rss, Loader2, Smile, Send, Megaphone, Pin, Lock, Trash2, Pencil, MoreVertical, Flag, UserRoundX, Link2, ShieldAlert, ChevronDown, ChevronRight, Share2 } from "lucide-react";
import { cn, countAllComments, insertReplyIntoTree } from '@/lib/utils';
import { useToast } from '@/hooks/use-toast';
import { useUser } from '@/hooks/use-user';
import { createComment, getCommentsForPost, togglePinToWall, deleteOwnPost } from '@/lib/actions/content-actions';
import type { CommunicationItem, DiscussionComment } from '@/lib/types';
import { MarkdownContent, getReferencedImageIndices } from '@/components/ui/markdown-content';
import { useIntercom } from './intercom-context';
import { ImageLightbox } from '@/components/ui/image-lightbox';
import { EncryptedImage } from '@/components/ui/encrypted-image';
import { BlurReveal, useAutoReblur } from '@/components/ui/blur-reveal';
import { LinkPreviewCard } from '@/components/ui/link-preview-card';
import { ConfirmActionDialog } from '@/components/ui/confirm-action-dialog';
import { CommentDialog } from '@/components/dialogs/comment-dialog';
import { RoleBadge } from '@/components/ui/role-badge';
import { buildPostPath } from '@/lib/utils/slugify';
import { CommentCard } from '@/components/content/comment-card';
import { ThreadCollapseHeader } from '@/components/content/thread-collapse-header';
import { PinToWallDialog } from '@/components/dialogs/pin-to-wall-dialog';
import { InlineReplyBox } from '@/components/content/inline-reply-box';
import { ModRemovalDialog } from '@/components/dialogs/mod-removal-dialog';
import { CardFooterButton } from '@/components/content/card-footer-button';
import { ShareAttribution, SharedToChip } from '@/components/content/share-attribution';
import { SharePostDialog } from '@/components/dialogs/share-post-dialog';
import { postKeyContext } from '@/lib/crypto/post-content-key';
import type { TribePost } from '@/lib/types';


export const IntercomFeedItem: React.FC<{ item: CommunicationItem }> = ({ item }) => {
  const { toast } = useToast();
  const { user, blurAdultContent } = useUser();
  // NSFW media blurs on the feed too (issue #32), gated by the user's setting.
  const blurActive = !!item.tribeIsNsfw && blurAdultContent;
  const { revealed: headerRevealed, reveal: revealHeader, ref: headerRef } = useAutoReblur<HTMLDivElement>();
  const router = useRouter();
  const { handleOpenEditPostDialog } = useIntercom();
  const displayTime = useTimeSince(item.timestamp);

  const isPost = item.type === 'mood-stream' || item.type === 'ring-post';
  const isOwnPost = isPost && !!user?.id && item.authorId === user.id;
  // Share model: a ring-post may be a share of a post in another tribe.
  const isShare = item.kind === 'share';
  const isSharer = !!user?.id && item.sharedById === user.id;
  const keyContext = postKeyContext({ ...item, tribeId: item.tribeId ?? null });
  const [shareDialogOpen, setShareDialogOpen] = useState(false);
  const [confirmRetract, setConfirmRetract] = useState(false);
  // The share dialog takes a TribePost-shaped object; it only needs id + key context.
  const shareDialogPost: TribePost | null = shareDialogOpen ? ({
    id: item.id,
    kind: item.kind,
    sourcePostId: item.sourcePostId,
    encryptionMode: item.encryptionMode,
    decryptVia: item.decryptVia,
    sourceTribe: item.sourceTribe,
    tribeId: item.tribeId,
    ring: item.ring,
    authorId: item.authorId ?? '',
    authorName: item.sender ?? '',
    authorAvatarFallback: item.avatarFallback ?? '',
    content: item.content ?? '',
    timestamp: item.timestamp,
    title: item.title,
  } as TribePost) : null;

  // ── Optimistic vibes (consolidated hook) ──
  const {
    vibeCount,
    recentVibes: currentRecentVibes,
    vibeDetails: currentVibeDetails,
    hasVibed: currentUserHasVibed,
    handleVibeSelection: rawHandleVibeSelection,
  } = useOptimisticVibes({
    targetId: item.id,
    targetType: 'post',
    serverVibeCount: item.vibes ?? 0,
    serverRecentVibes: item.recentVibes || [],
    serverVibeDetails: item.vibeDetails || [],
    serverHasVibed: item.hasVibed || false,
    serverSelectedVibe: item.selectedVibe ?? null,
    canSeeReactors: isOwnPost,
    currentUserId: user?.id,
    currentUserName: user?.name,
  });

  // Guard: only allow vibing on post items
  const handleVibeSelection = useCallback(
    (vibe: string) => { if (isPost) rawHandleVibeSelection(vibe); },
    [isPost, rawHandleVibeSelection],
  );

  const [showReply, setShowReply] = useState(false);
  const [replyText, setReplyText] = useState('');
  const [isSendingReply, setIsSendingReply] = useState(false);
  // Comments section defaults to collapsed here, so persist relative to that default.
  const [commentsCollapsed, setCommentsCollapsed] = useCollapsedState('comments-section', item.id, true);
  const showComments = !commentsCollapsed;
  const setShowComments = useCallback((value: boolean) => setCommentsCollapsed(!value), [setCommentsCollapsed]);
  const [loadedComments, setLoadedComments] = useState<DiscussionComment[]>([]);
  const [isLoadingComments, setIsLoadingComments] = useState(false);
  const [commentCount, setCommentCount] = useState(item.comments ?? 0);
  const [isPinned, setIsPinned] = useState(item.pinnedToWall ?? false);
  const [isPinning, setIsPinning] = useState(false);
  const [isDeleted, setIsDeleted] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [isBlockDialogOpen, setIsBlockDialogOpen] = useState(false);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [lightboxIndex, setLightboxIndex] = useState(0);

  const isGlobalAdmin = user?.role === 'Admin';
  const isTribeSpeaker = isGlobalAdmin || (item.currentUserTribeRole ? ['founder', 'speaker'].includes(item.currentUserTribeRole) : false);
  const replyRef = useRef<HTMLDivElement>(null);
  const isMobile = useIsMobile();
  const [replyDialogOpen, setReplyDialogOpen] = useState(false);
  const [pinDialogOpen, setPinDialogOpen] = useState(false);
  const [modRemoveOpen, setModRemoveOpen] = useState(false);
  const [isAdminDeleteDialogOpen, setIsAdminDeleteDialogOpen] = useState(false);
  const [isBodyCollapsed, setIsBodyCollapsed] = useCollapsedState('post-body', item.id, false);

  const [isMenuOpen, setIsMenuOpen] = useState(false);

  // Mobile: double-tap ⋮ menu button to toggle body collapse
  const handleMenuDoubleTap = useDoubleTap({
    onDoubleTap: useCallback(() => {
      setIsBodyCollapsed(prev => !prev);
      triggerHaptic(ImpactStyle.Light);
    }, []),
    onSingleTap: useCallback(() => {
      setIsMenuOpen(true);
    }, []),
  });

  const loadComments = async () => {
    if (!isPost) return;
    setIsLoadingComments(true);
    try {
      const comments = await getCommentsForPost(item.id);
      setLoadedComments(comments);
      setCommentCount(countAllComments(comments));
    } catch { /* ignore */ } finally {
      setIsLoadingComments(false);
    }
  };

  const handleCommentAdded = (newReply?: DiscussionComment) => {
    if (newReply) {
      setLoadedComments(prev => insertReplyIntoTree(prev, newReply));
      setCommentCount(prev => prev + 1);
    }
    loadComments();
  };

  const handleToggleComments = async () => {
    if (!showComments && loadedComments.length === 0) {
      await loadComments();
    }
    setShowComments(!showComments);
  };

  const handleSendReply = async () => {
    if (!replyText.trim() || !isPost) return;
    setIsSendingReply(true);
    try {
      // Encrypt comment if post is encrypted (private tribe)
      let encPayload: { ciphertextBase64: string; iv: string } | undefined;
      if (item.isEncrypted && (item.tribeId || item.encryptionMode === 'post_dek')) {
        const { encryptForPost } = await import('@/lib/crypto/post-content-key');
        encPayload = await encryptForPost(replyText.trim(), keyContext, user?.id);
      }

      const result = await createComment(item.id, replyText.trim(), undefined, encPayload);
      if (result && typeof result === 'object' && 'serverError' in result) {
        throw new Error(result.serverError as string);
      }
      toast({ title: 'Reply sent', description: 'Your comment has been posted.' });
      setReplyText('');
      setShowReply(false);
      setLoadedComments(prev => [...prev, result as DiscussionComment]);
      setCommentCount(prev => prev + 1);
      setShowComments(true);
      loadComments();
    } catch (e: unknown) {
      const message = e instanceof Error ? e.message : 'An unexpected error occurred';
      toast({ title: 'Error', description: message, variant: 'destructive' });
    } finally {
      setIsSendingReply(false);
    }
  };

  // Hide deleted posts
  if (isDeleted) return null;

  let icon = <Rss className="h-5 w-5 text-primary" />;
  let title = "";
  let subtitle = "";
  let body = "";
  if (item.type === "mood-stream") {
    icon = <Rss className="h-5 w-5 text-accent" />;
    title = item.sender || "Unknown";
    subtitle = `in ${item.moodName || "Mood"} Stream`;
    body = item.content || "";
  } else if (item.type === "ring-post") {
    const ringLabels: Record<string, string> = {
      journal: '🪞 Journal',
      inner_circle: '❤️ Inner Circle',
      my_people: '🤝 My People',
      tribes: '👥 Tribes',
    };
    icon = item.pinnedToWall
      ? <Megaphone className="h-5 w-5 text-amber-500" />
      : <Rss className="h-5 w-5 text-primary" />;
    title = item.sender || "Unknown";
    subtitle = item.pinnedToWall
      ? `📌 Wall update`
      : (item.ring ? ringLabels[item.ring] || 'Post' : 'Post');
    if (item.moodName) subtitle += ` • ${item.moodName}`;
    if (item.isEncrypted) subtitle += ' 🔒';
    body = item.content || "";
  }



  const cardContent = (
    <Card 
      id={`post-${item.id}`}
      className="shadow-none sm:shadow-md hover:sm:shadow-lg transition-shadow duration-200 overflow-visible"
    >
      <CardHeader className="p-3 sm:p-4 pb-2 sm:pb-3">
        <div className="flex items-start space-x-3">
          {!item.authorIsAlias && item.authorId ? (
            <Link href={profilePath(item.authorId!, item.authorSlug)} className="shrink-0">
              <UserAvatar 
                user={{ name: item.sender || item.tribeName, avatar: item.avatarSrc }} 
                className="h-10 w-10 cursor-pointer hover:ring-2 hover:ring-primary/30 transition-all" 
                fallback={item.avatarFallback || "N/A"}
                dataAiHint={item.dataAiHint || "avatar"}
              />
            </Link>
          ) : (
            <UserAvatar 
              user={{ name: item.sender || item.tribeName, avatar: item.avatarSrc }} 
              className="h-10 w-10 shrink-0" 
              fallback={item.avatarFallback || "N/A"}
              dataAiHint={item.dataAiHint || "avatar"}
            />
          )}
          <div className="flex-1 min-w-0">
            <div className="flex justify-between items-center">
              <div className="flex items-center gap-2">
                {!item.authorIsAlias && item.authorId ? (
                  <Link href={profilePath(item.authorId!, item.authorSlug)} className="hover:underline decoration-primary/30 underline-offset-2">
                    <CardTitle className="text-md font-semibold tracking-normal truncate">{title}</CardTitle>
                  </Link>
                ) : (
                  <Link href={buildPostPath(item.id, item.slug, item.tribeSlug)} className="hover:underline decoration-primary/30 decoration-2">
                    <CardTitle className="text-md font-semibold tracking-normal truncate">{title}</CardTitle>
                  </Link>
                )}
                {item.authorTribeRole && (
                  <RoleBadge role={item.authorTribeRole} tribeName={item.tribeName} showLabel={!isMobile} />
                )}
              </div>
              <span className="text-xs text-muted-foreground whitespace-nowrap hover:underline cursor-pointer">
                <Link href={buildPostPath(item.id, item.slug, item.tribeSlug)}>
                  {displayTime}
                </Link>
                {item.editedAt && <span className="ml-1 opacity-70" title={`Edited ${item.editedAt.toLocaleString()}`}>(edited)</span>}
              </span>
            </div>
            <CardDescription className="text-xs">
              {subtitle}
              {(item.type === 'mood-stream' || item.type === 'ring-post') && item.tribeName && (
                <> • from <Link href={`/tribes/${item.tribeId}`} className="font-medium text-primary hover:underline">{item.tribeName}</Link></>
              )}
            </CardDescription>
            {isShare && (
              <ShareAttribution
                className="mt-1"
                sharedByName={item.sharedByName}
                sharedById={item.sharedById}
                sharedAt={item.sharedAt}
                sourceTribe={item.sourceTribe}
                sourcePostId={item.sourcePostId}
                sourceSlug={item.sourceSlug}
                caption={item.shareCaption}
              />
            )}
            {!isShare && isPost && <SharedToChip className="mt-1" sharedToTribes={item.sharedToTribes} />}
          </div>
          <div className="ml-auto pl-2 text-muted-foreground flex items-center gap-1">
            {isPost && (
              <>
                <Link href={buildPostPath(item.id, item.slug, item.tribeSlug)} className="p-1.5 text-muted-foreground hover:text-primary rounded-md hover:bg-muted transition-colors" title="View Post">
                  <Link2 className="h-4 w-4" />
                </Link>
                <ResponsiveMenu open={isMenuOpen} onOpenChange={setIsMenuOpen}>
                  <ResponsiveMenuTrigger asChild>
                    <Button 
                      variant="ghost" 
                      size="icon" 
                      className="h-8 w-8 touch-target-44 text-muted-foreground -mr-2"
                      onClick={isMobile ? handleMenuDoubleTap : undefined}
                    >
                      <MoreVertical className="h-4 w-4" />
                    </Button>
                  </ResponsiveMenuTrigger>
                  <ResponsiveMenuContent align="end">
                  <ResponsiveMenuItem onClick={() => {
                    const url = `${window.location.origin}${buildPostPath(item.id, item.slug, item.tribeSlug)}`;
                    navigator.clipboard.writeText(url);
                    toast({ title: 'Link copied', description: 'Post link copied to clipboard.' });
                  }}>
                    <Link2 className="mr-2 h-4 w-4" /> Copy Link
                  </ResponsiveMenuItem>
                  <ResponsiveMenuItem onClick={() => {
                      setIsBodyCollapsed(!isBodyCollapsed);
                      triggerHaptic(ImpactStyle.Light);
                    }}>
                      {isBodyCollapsed ? (
                        <>
                          <ChevronDown className="mr-2 h-4 w-4" /> Expand Post
                        </>
                      ) : (
                        <>
                          <ChevronRight className="mr-2 h-4 w-4" /> Collapse Post
                        </>
                      )}
                    </ResponsiveMenuItem>
                  <ResponsiveMenuSeparator />
                  {item.type === 'ring-post' && item.ring === 'tribes' && item.tribeId && (
                    <ResponsiveMenuItem onClick={() => setShareDialogOpen(true)} data-testid="menu-share-to-tribe">
                      <Share2 className="mr-2 h-4 w-4" /> Share to another tribe
                    </ResponsiveMenuItem>
                  )}
                  {isShare && (isSharer || isOwnPost || isTribeSpeaker) && (
                    <ResponsiveMenuItem className="text-destructive focus:text-destructive" onClick={() => setConfirmRetract(true)} data-testid="menu-remove-share">
                      <Trash2 className="mr-2 h-4 w-4" /> Remove from {item.tribeName ?? 'this tribe'}
                    </ResponsiveMenuItem>
                  )}
                  {item.type === 'ring-post' && item.ring === 'tribes' && item.tribeId && <ResponsiveMenuSeparator />}
                  {isTribeSpeaker && item.type === 'ring-post' && item.tribeId && (
                    <>
                      <ResponsiveMenuItem onClick={async () => {
                          try {
                            const { togglePinTribePost } = await import('@/lib/actions/content-actions');
                            const { pinned } = await togglePinTribePost(item.id);
                            toast({ 
                              title: pinned ? 'Post Pinned' : 'Post Unpinned', 
                              description: pinned ? 'This post will stay at the top of the tribe feed.' : 'Post unpinned from top.' 
                            });
                          } catch (err: unknown) {
                            toast({ variant: 'destructive', title: 'Error', description: 'Failed to toggle pin.' });
                          }
                      }}>
                        <Pin className="mr-2 h-4 w-4" /> Pin to Tribe Top
                      </ResponsiveMenuItem>
                      <ResponsiveMenuSeparator />
                    </>
                  )}
                  {!isOwnPost && (
                    <>
                      <ResponsiveMenuItem onClick={async () => {
                         try {
                           const { reportPost } = await import('@/lib/actions/content-actions');
                           await reportPost({
                             postId: item.id,
                             // Don't disclose a decrypted title to moderators for E2E posts
                             postTitle: item.isEncrypted ? undefined : item.title,
                             reporterName: user?.name || 'Anonymous',
                             reason: 'Reported from feed',
                           });
                           toast({ title: 'Post Reported', description: 'An admin will review it.' });
                         } catch (e) {
                           toast({ variant: 'destructive', title: 'Error', description: 'Failed to report.' });
                         }
                      }}>
                        <Flag className="mr-2 h-4 w-4" /> Report Post
                      </ResponsiveMenuItem>
                      <ResponsiveMenuItem
                        className="text-destructive focus:text-destructive"
                        onClick={() => setIsBlockDialogOpen(true)}
                      >
                        <UserRoundX className="mr-2 h-4 w-4" /> Block User
                      </ResponsiveMenuItem>
                    </>
                  )}
                  {isOwnPost && !isShare && (
                    <>
                      <ResponsiveMenuItem onClick={() => handleOpenEditPostDialog(item)}>
                        <Pencil className="mr-2 h-4 w-4" /> Edit Post
                      </ResponsiveMenuItem>
                      {!isGlobalAdmin && (
                        <ResponsiveMenuItem className="text-destructive focus:text-destructive" onClick={() => setConfirmDelete(true)}>
                          <Trash2 className="mr-2 h-4 w-4" /> Delete Post
                        </ResponsiveMenuItem>
                      )}
                    </>
                  )}
                  {isTribeSpeaker && !isOwnPost && item.tribeId && !isShare && (
                    <ResponsiveMenuItem className="text-destructive focus:text-destructive" onClick={() => setModRemoveOpen(true)}>
                      <ShieldAlert className="mr-2 h-4 w-4" /> Remove Post (Mod)
                    </ResponsiveMenuItem>
                  )}
                  {isGlobalAdmin && (
                    <ResponsiveMenuItem className="text-destructive focus:text-destructive" onClick={() => setIsAdminDeleteDialogOpen(true)}>
                      <Trash2 className="mr-2 h-4 w-4" /> Delete Post (Admin)
                    </ResponsiveMenuItem>
                  )}
                </ResponsiveMenuContent>
              </ResponsiveMenu>
            </>
          )}
          {/* Desktop: chevron to collapse/expand post body */}
          {isPost && (
            <button
              onClick={() => { setIsBodyCollapsed(!isBodyCollapsed); triggerHaptic(ImpactStyle.Light); }}
              className="hidden md:flex p-1.5 text-muted-foreground hover:text-primary rounded-md hover:bg-muted transition-colors items-center justify-center"
              title={isBodyCollapsed ? "Expand post" : "Collapse post"}
            >
              {isBodyCollapsed ? (
                <ChevronRight className="h-4 w-4" />
              ) : (
                <ChevronDown className="h-4 w-4" />
              )}
            </button>
          )}
          </div>
        </div>
      </CardHeader>
      <CardContent className="p-3 sm:p-4 pt-2 sm:pt-3">
        {item.title && <h3 className="text-lg font-semibold mb-1.5 text-foreground tracking-tight">{item.title}</h3>}
        {!isBodyCollapsed && (<>
        {/* Multi-image support — only show images NOT referenced inline via [img:N] */}
        {(() => {
          const allImages = item.imageUrls?.length ? item.imageUrls : (item.imageUrl ? [item.imageUrl] : []);
          const inlineRefs = body ? getReferencedImageIndices(body) : new Set<number>();
          const headerImages = allImages.filter((_, idx) => !inlineRefs.has(idx + 1));
          
          if (headerImages.length > 0) {
            const grid = (
              <div className={cn(
                "mb-3 grid gap-2 overflow-hidden rounded-md border bg-muted/20",
                headerImages.length === 1 ? "grid-cols-1" :
                  headerImages.length === 2 ? "grid-cols-2" :
                    headerImages.length === 3 ? "grid-cols-2" :
                      "grid-cols-2"
              )}>
                {headerImages.map((urlOrId, idx) => {
                  // Find the original index in allImages for lightbox
                  const origIdx = allImages.indexOf(urlOrId);
                  return (
                    <div 
                      key={idx} 
                      className={cn(
                        "relative overflow-hidden cursor-pointer group",
                        headerImages.length === 1
                          ? "flex items-center justify-center max-h-[500px]"
                          : "aspect-square",
                        headerImages.length === 3 && idx === 0 && "row-span-2 aspect-auto"
                      )}
                      onClick={(e) => { e.preventDefault(); e.stopPropagation(); setLightboxIndex(origIdx >= 0 ? origIdx : idx); setLightboxOpen(true); }}
                    >
                      <div className="absolute inset-0 bg-black/0 group-hover:bg-black/10 transition-colors z-10" />
                      {item.isEncrypted ? (
                        <EncryptedImage fileId={urlOrId} postId={item.id} ring={item.ring} tribeId={item.tribeId} keyContext={keyContext} alt={`${item.imageAlt || "Communication media"} ${idx + 1}`} className={cn(
                          "transition-transform duration-300 group-hover:scale-105",
                          headerImages.length === 1
                            ? "max-w-full max-h-[500px] w-auto h-auto object-contain"
                            : "w-full h-full object-cover"
                        )} />
                      ) : (
                        /* eslint-disable-next-line @next/next/no-img-element */
                        <img src={urlOrId} alt={`${item.imageAlt || "Communication media"} ${idx + 1}`} className={cn(
                          "transition-transform duration-300 group-hover:scale-105",
                          headerImages.length === 1
                            ? "max-w-full max-h-[500px] w-auto h-auto object-contain"
                            : "w-full h-full object-cover"
                        )} />
                      )}
                    </div>
                  );
                })}
              </div>
            );
            if (blurActive && !headerRevealed) {
              return <BlurReveal onReveal={revealHeader}>{grid}</BlurReveal>;
            }
            // Revealed: ref auto-re-blurs the header once it scrolls out of view.
            return <div ref={blurActive ? headerRef : undefined}>{grid}</div>;
          }
          return null;
        })()}
        {body && <MarkdownContent
          content={body}
          imageUrls={item.imageUrls?.length ? item.imageUrls : (item.imageUrl ? [item.imageUrl] : undefined)}
          isEncrypted={item.isEncrypted}
          postId={item.id}
          ring={item.ring}
          tribeId={item.tribeId}
          keyContext={keyContext}
          blurImages={blurActive}
          onImageClick={(idx) => { setLightboxIndex(idx); setLightboxOpen(true); }}
        />}
        {/* Link preview card */}
        {item.linkUrl && (
          <div className="mt-2">
            <LinkPreviewCard
              url={item.linkUrl}
              title={item.linkTitle}
              description={item.linkDescription}
              imageUrl={item.linkImage}
              siteName={item.linkSiteName}
            />
          </div>
        )}
        {item.promotedByName && (
          <p className="text-xs text-muted-foreground mt-2 flex items-center gap-1">
            <Megaphone className="h-3 w-3" /> Promoted by {item.promotedByName}
          </p>
        )}
        </>)}
      </CardContent>
      <CardFooter className="p-3 sm:p-4 pt-2 sm:pt-3 flex items-center justify-start flex-wrap gap-x-2 sm:gap-x-4 gap-y-1 border-t">
        {isPost && (
          <VibePicker
            vibeCount={vibeCount}
            recentVibes={currentRecentVibes}
            vibeDetails={currentVibeDetails}
            hasVibed={currentUserHasVibed}
            isAuthor={isOwnPost}
            onVibeSelect={handleVibeSelection}
          />
        )}
        {isPost && (
          <CardFooterButton icon={MessageSquareText} loading={isLoadingComments} onClick={handleToggleComments}>
            {commentCount}
          </CardFooterButton>
        )}
        {isPost && (
          <CardFooterButton
            icon={Send}
            label="Reply"
            onClick={() => {
              if (isMobile) {
                setReplyDialogOpen(true);
              } else {
                setShowReply(!showReply);
              }
            }}
          />
        )}
        {/* Pin to Wall button — visible on all own posts */}
        {isOwnPost && (
          <CardFooterButton
            icon={Pin}
            label={isPinned ? 'Pinned' : 'Pin to Wall'}
            loading={isPinning}
            disabled={isPinning}
            iconClassName={isPinned ? 'fill-amber-600' : undefined}
            className={cn("hover:text-amber-600", isPinned && "text-amber-600")}
            onClick={async () => {
              if (item.isEncrypted && !isPinned) {
                setPinDialogOpen(true);
                return;
              }
              setIsPinning(true);
              try {
                const result = await togglePinToWall(item.id);
                setIsPinned(result.pinned);
                toast({
                  title: result.pinned ? "Pinned to Wall" : "Unpinned from Wall",
                  description: result.pinned ? "This post will now appear on your public wall." : "This post has been removed from your wall.",
                });
              } catch (error) {
                toast({
                  title: "Error",
                  description: "Failed to update wall status.",
                  variant: "destructive"
                });
              } finally {
                setIsPinning(false);
              }
            }}
          />
        )}
        {isOwnPost && confirmDelete && (
          <ConfirmActionDialog
            open={confirmDelete}
            onOpenChange={setConfirmDelete}
            title="Delete Post"
            description="Are you sure you want to permanently delete this post? This action cannot be undone."
            confirmText="Delete"
            destructive={true}
            onConfirm={async () => {
              setIsDeleting(true);
              try {
                await deleteOwnPost(item.id);
                setIsDeleted(true);
                toast({ title: 'Post deleted', description: 'Your post has been permanently removed.' });
              } catch (err) {
                toast({ title: 'Error', description: 'Could not delete post.', variant: 'destructive' });
              } finally {
                setIsDeleting(false);
                setConfirmDelete(false);
              }
            }}
          />
        )}
      </CardFooter>
      {commentCount > 0 && (
        <div className="px-3 sm:px-4 border-t pt-2 pb-1">
          <ThreadCollapseHeader
            count={commentCount}
            isExpanded={showComments}
            onToggle={handleToggleComments}
          />
        </div>
      )}
      {showComments && loadedComments.length > 0 && (
        <div className="px-3 sm:px-4 pb-2 space-y-3">
          {loadedComments.map(comment => (
            <CommentCard 
              key={comment.id} 
              comment={comment} 
              postId={item.id} 
              currentUserId={user?.id}
              postAuthorId={item.authorId}
              onCommentAdded={handleCommentAdded}
              tribeId={item.tribeId}
              isPublic={!item.isEncrypted}
              keyContext={keyContext}
            />
          ))}
        </div>
      )}
      {showComments && loadedComments.length === 0 && !isLoadingComments && (
        <div className={cn("px-3 sm:px-4 pb-3 pt-2", commentCount === 0 && "border-t")}>
          <p className="text-xs text-muted-foreground text-center py-2">No comments yet — be the first to reply!</p>
        </div>
      )}
      {!isMobile && showReply && (
        <InlineReplyBox
          ref={replyRef}
          value={replyText}
          onChange={setReplyText}
          onSend={handleSendReply}
          isSending={isSendingReply}
        />
      )}
      <CommentDialog
        isOpen={replyDialogOpen}
        onOpenChange={setReplyDialogOpen}
        onConfirmComment={async (content) => {
            try {
              // Encrypt comment if post is encrypted (private tribe)
              let encPayload: { ciphertextBase64: string; iv: string } | undefined;
              if (item.isEncrypted && (item.tribeId || item.encryptionMode === 'post_dek')) {
                const { encryptForPost } = await import('@/lib/crypto/post-content-key');
                encPayload = await encryptForPost(content.trim(), keyContext, user?.id);
              }

              const result = await createComment(item.id, content.trim(), undefined, encPayload);
              if (result && typeof result === 'object' && 'serverError' in result) {
                throw new Error(result.serverError as string);
              }
              toast({ title: 'Reply sent', description: 'Your comment has been posted.' });
              setLoadedComments(prev => [...prev, result as DiscussionComment]);
              setCommentCount(prev => prev + 1);
              setShowComments(true);
              loadComments();
            } catch (e: unknown) {
              const message = e instanceof Error ? e.message : 'An unexpected error occurred';
              toast({ title: 'Error', description: message, variant: 'destructive' });
            }
        }}
        postTitle={item.title}
      />
      <ImageLightbox 
        images={item.imageUrls?.length ? item.imageUrls : (item.imageUrl ? [item.imageUrl] : [])} 
        initialIndex={lightboxIndex}
        open={lightboxOpen}
        onOpenChange={setLightboxOpen}
        isEncrypted={item.isEncrypted}
        postId={item.id}
        ring={item.ring}
        tribeId={item.tribeId}
        keyContext={keyContext}
      />
      <SharePostDialog
        isOpen={shareDialogOpen}
        onOpenChange={setShareDialogOpen}
        post={shareDialogPost}
        onShared={() => router.refresh()}
      />
      <ConfirmActionDialog
        open={confirmRetract}
        onOpenChange={setConfirmRetract}
        title="Remove from this tribe"
        description="This removes the shared post from this tribe only. The original post and its comments are not affected."
        confirmText="Remove"
        destructive={true}
        onConfirm={async () => {
          try {
            const { deleteShare } = await import('@/lib/actions/content-actions');
            await deleteShare(item.id);
            toast({ title: 'Share removed', description: 'The post no longer appears in that tribe.' });
            setIsDeleted(true);
          } catch (e) {
            toast({ title: 'Error', description: e instanceof Error ? e.message : 'Could not remove share.', variant: 'destructive' });
          }
        }}
      />

      <ConfirmActionDialog
        open={isBlockDialogOpen}
        onOpenChange={setIsBlockDialogOpen}
        title={`Block ${item.sender || 'this user'}?`}
        description="Are you sure you want to block this user? You will no longer see their posts or messages."
        confirmText="Block"
        destructive={true}
        onConfirm={async () => {
          try {
            if (!item.authorId) throw new Error('Cannot block: author unknown');
            const { blockUser } = await import('@/lib/actions/bond-actions');
            await blockUser(item.authorId, 'Blocked from intercom feed');
            window.location.reload();
          } catch (err) {
            console.error('Block failed:', err);
            toast({ title: 'Block failed', description: 'Could not block this user. Please try again.', variant: 'destructive' });
          }
        }}
      />

      <PinToWallDialog
        open={pinDialogOpen}
        onOpenChange={setPinDialogOpen}
        postId={item.id}
        decryptedContent={item.content ?? ''}
        decryptedTitle={item.title || undefined}
        onSuccess={() => setIsPinned(true)}
      />

      <ModRemovalDialog
        open={modRemoveOpen}
        onOpenChange={setModRemoveOpen}
        onConfirm={async (reason, preventRepost) => {
          try {
            const { removePost } = await import('@/lib/actions/content-actions');
            await removePost({ postId: item.id, reason, preventRepost });
            toast({ title: 'Post Removed', description: 'Content has been removed.' });
            setIsDeleted(true);
          } catch (err) {
            toast({ variant: 'destructive', title: 'Error', description: 'Failed to remove post.' });
          }
        }}
        postTitle={item.title || undefined}
      />

      <ConfirmActionDialog
        open={isAdminDeleteDialogOpen}
        onOpenChange={setIsAdminDeleteDialogOpen}
        title="Permanently Delete Post (Admin)"
        description="This will permanently delete this post and all associated data (comments, vibes, reports, encryption keys). Media files will be queued for cleanup after 30 days. This cannot be undone."
        confirmText="Delete Permanently"
        destructive={true}
        onConfirm={async () => {
          try {
            const { adminDeletePost } = await import('@/lib/actions/content-actions');
            await adminDeletePost(item.id);
            toast({ title: 'Post Permanently Deleted', description: 'The post and all associated data have been removed.' });
            setIsDeleted(true);
          } catch (err) {
            toast({ variant: 'destructive', title: 'Error', description: 'Failed to delete post.' });
          }
        }}
      />
    </Card>
  );
  return cardContent;
};
