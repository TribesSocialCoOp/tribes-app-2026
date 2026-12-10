"use client";

import React, { useState, useEffect, useCallback } from 'react';
import { Button } from "@/components/ui/button";
import { ScrollArea } from '@/components/ui/scroll-area';
import { Share2, UserCircle, AtSign, Loader2, Lock, Globe, Check, X } from 'lucide-react';
import { useToast } from "@/hooks/use-toast";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { getUserProfile } from '@/lib/actions/profile-actions';
import { getShareOptions, sharePost, deleteShare, type SharePostTarget } from '@/lib/actions/content-actions';
import { useUser } from '@/hooks/use-user';
import type { TribePost, UserProfile } from '@/lib/types';
import type { ShareOptions, ShareTargetOption } from '@/lib/services/post-share-service';
import {
  ResponsiveDialog, ResponsiveDialogHeader, ResponsiveDialogTitle,
  ResponsiveDialogDescription, ResponsiveDialogFooter
} from "@/components/ui/responsive-dialog";
import { cn } from '@/lib/utils';

interface SharePostDialogProps {
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  /** The post as rendered (a share row is fine: it resolves to its source). */
  post: TribePost | null;
  /** Called after shares were created or retracted so the caller can refresh. */
  onShared?: () => void;
}

/**
 * Share an existing post into other tribes the user belongs to. Creates SHARE
 * rows that reference the source (docs/plans/primary-share-model.md §3.6):
 *  - public sources go to public tribes, private sources to private tribes;
 *  - private (post_dek) sources: the DEK is unwrapped with a tribe key this
 *    device already holds and re-wrapped under each target tribe's key here,
 *    so the ciphertext never changes and nothing leaves the device in clear;
 *  - already-shared tribes show as checked with a Remove action when allowed.
 */
export function SharePostDialog({ isOpen, onOpenChange, post, onShared }: SharePostDialogProps) {
  const { toast } = useToast();
  const { user: sessionUser } = useUser();
  const [userProfile, setUserProfile] = useState<UserProfile | null>(null);
  const [options, setOptions] = useState<ShareOptions | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const [selected, setSelected] = useState<Record<string, string>>({}); // tribeId → persona
  const [toRemove, setToRemove] = useState<Set<string>>(new Set()); // shareIds
  const [caption, setCaption] = useState('');

  const load = useCallback(async () => {
    if (!post || !sessionUser) return;
    setIsLoading(true);
    try {
      const [profile, opts] = await Promise.all([
        getUserProfile(sessionUser.id),
        getShareOptions(post.id),
      ]);
      setUserProfile(profile);
      setOptions(opts);
      setSelected({});
      setToRemove(new Set());
      setCaption('');
    } catch (e) {
      toast({ variant: 'destructive', title: 'Could not load tribes', description: e instanceof Error ? e.message : 'Please try again.' });
    } finally {
      setIsLoading(false);
    }
  }, [post, sessionUser, toast]);

  useEffect(() => {
    if (isOpen) load();
  }, [isOpen, load]);

  if (!post) return null;

  const identityOptions = [
    { value: 'main_profile', label: userProfile?.name || 'Main Profile', icon: UserCircle },
    ...(userProfile?.aliases?.map(a => ({ value: a.name, label: a.name, icon: AtSign })) || []),
  ];

  const toggle = (t: ShareTargetOption, checked: boolean) => {
    if (t.existingShareId) {
      // Already shared: unchecking queues a retraction (when allowed)
      setToRemove(prev => {
        const next = new Set(prev);
        if (checked) next.delete(t.existingShareId!); else next.add(t.existingShareId!);
        return next;
      });
      return;
    }
    setSelected(prev => {
      const next = { ...prev };
      if (checked) next[t.tribeId] = 'main_profile'; else delete next[t.tribeId];
      return next;
    });
  };

  const handleConfirm = async () => {
    if (!options || !sessionUser) return;
    setIsSaving(true);
    try {
      const targets: SharePostTarget[] = [];
      const needDek = Object.keys(selected).filter(id => options.targets.find(t => t.tribeId === id)?.needsDek);
      let grants: Awaited<ReturnType<typeof import('@/lib/crypto/post-content-key').wrapDekForTribes>> = [];
      if (needDek.length > 0) {
        const { resolvePostContentKey, postKeyContext, wrapDekForTribes } = await import('@/lib/crypto/post-content-key');
        const dek = await resolvePostContentKey(postKeyContext(post), sessionUser.id);
        if (!dek) {
          throw new Error('Your device does not hold the key for this post yet. Wait for keys to sync and try again.');
        }
        try {
          grants = await wrapDekForTribes(dek, needDek, sessionUser.id);
        } catch (e) {
          const missing = (e as Error & { tribeId?: string }).tribeId;
          const name = options.targets.find(t => t.tribeId === missing)?.name ?? 'that tribe';
          throw new Error(`The encryption key for ${name} has not synced to this device yet. Open the tribe once, then try again.`);
        }
      }
      for (const [tribeId, persona] of Object.entries(selected)) {
        targets.push({ tribeId, persona, dekGrant: grants.find(g => g.tribeId === tribeId) });
      }

      let shared = 0;
      if (targets.length > 0) {
        const res = await sharePost({ postId: post.id, targets, caption: caption.trim() || undefined });
        shared = res.shares.length;
      }
      let removed = 0;
      for (const shareId of toRemove) {
        await deleteShare(shareId);
        removed++;
      }
      const parts: string[] = [];
      if (shared > 0) parts.push(`shared to ${shared} tribe${shared === 1 ? '' : 's'}`);
      if (removed > 0) parts.push(`removed from ${removed} tribe${removed === 1 ? '' : 's'}`);
      toast({ title: 'Sharing updated', description: parts.length ? parts.join(', ') + '.' : 'No changes.' });
      onShared?.();
      onOpenChange(false);
    } catch (e) {
      toast({ variant: 'destructive', title: 'Share failed', description: e instanceof Error ? e.message : 'Please try again.' });
    } finally {
      setIsSaving(false);
    }
  };

  const hasChanges = Object.keys(selected).length > 0 || toRemove.size > 0;

  return (
    <ResponsiveDialog open={isOpen} onOpenChange={onOpenChange} className="sm:max-w-xl">
      <ResponsiveDialogHeader>
        <ResponsiveDialogTitle className="flex items-center">
          <Share2 className="mr-2 h-5 w-5 text-primary" /> Share to a tribe
        </ResponsiveDialogTitle>
        <ResponsiveDialogDescription>
          {options?.isEncrypted
            ? 'Private posts can be shared to other private tribes you belong to. Comments and reactions stay in one thread.'
            : 'Choose the tribes you belong to that should see this post. Comments and reactions stay in one thread.'}
        </ResponsiveDialogDescription>
      </ResponsiveDialogHeader>

      <div className="py-2" data-testid="share-dialog">
        {isLoading || !options ? (
          <div className="flex items-center justify-center h-40">
            <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
          </div>
        ) : (
          <ScrollArea className="h-auto max-h-[50vh]">
            <div className="space-y-2 pr-2">
              {options.targets.length === 0 && (
                <p className="text-sm text-muted-foreground text-center py-4">You are not a member of any other tribe.</p>
              )}
              {options.targets.map((t) => {
                const isExisting = !!t.existingShareId;
                const isChecked = isExisting ? !toRemove.has(t.existingShareId!) : !!selected[t.tribeId];
                const disabled = isExisting ? !t.canRemove : !t.eligible;
                return (
                  <div
                    key={t.tribeId}
                    data-testid={`share-target-${t.tribeId}`}
                    data-eligible={isExisting ? t.canRemove : t.eligible}
                    className={cn('p-3 border rounded-lg transition-colors', isChecked && 'bg-muted/50', disabled && 'opacity-60')}
                  >
                    <div className="flex items-center space-x-3">
                      <Checkbox
                        id={`share-${t.tribeId}`}
                        checked={isChecked}
                        disabled={disabled}
                        onCheckedChange={(checked) => toggle(t, !!checked)}
                      />
                      <Label htmlFor={`share-${t.tribeId}`} className="font-medium flex-1 cursor-pointer flex items-center gap-2">
                        {t.isPublic ? <Globe className="h-3.5 w-3.5 text-muted-foreground" /> : <Lock className="h-3.5 w-3.5 text-emerald-500" />}
                        {t.name}
                        {t.isNsfw && <span className="text-[10px] uppercase text-destructive font-bold">18+</span>}
                        {isExisting && (
                          <span className="text-[10px] uppercase tracking-wide text-muted-foreground inline-flex items-center gap-0.5">
                            {toRemove.has(t.existingShareId!) ? <><X className="h-3 w-3" /> removing</> : <><Check className="h-3 w-3" /> shared</>}
                          </span>
                        )}
                      </Label>
                    </div>
                    {!isExisting && !t.eligible && t.reason && (
                      <p className="pl-8 pt-1 text-xs text-muted-foreground">{t.reason}</p>
                    )}
                    {isExisting && !t.canRemove && (
                      <p className="pl-8 pt-1 text-xs text-muted-foreground">Already shared here by someone else.</p>
                    )}
                    {!isExisting && isChecked && identityOptions.length > 1 && (
                      <div className="pl-8 pt-2">
                        <Select value={selected[t.tribeId]} onValueChange={(v) => setSelected(prev => ({ ...prev, [t.tribeId]: v }))}>
                          <SelectTrigger className="h-9"><SelectValue placeholder="Share as..." /></SelectTrigger>
                          <SelectContent>
                            {identityOptions.map(opt => (
                              <SelectItem key={opt.value} value={opt.value}>
                                <div className="flex items-center">
                                  <opt.icon className="mr-2 h-4 w-4 text-muted-foreground" />
                                  <span>{opt.label}</span>
                                </div>
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                    )}
                  </div>
                );
              })}
              {Object.keys(selected).length > 0 && !options.isEncrypted && (
                <div className="pt-2">
                  <Label htmlFor="share-caption" className="text-xs text-muted-foreground">Add a note (optional)</Label>
                  <Textarea
                    id="share-caption"
                    value={caption}
                    onChange={(e) => setCaption(e.target.value.slice(0, 280))}
                    placeholder="Why you're sharing this…"
                    className="mt-1 min-h-[60px]"
                  />
                </div>
              )}
            </div>
          </ScrollArea>
        )}
      </div>

      <ResponsiveDialogFooter>
        <Button variant="outline" type="button" onClick={() => onOpenChange(false)} disabled={isSaving}>Cancel</Button>
        <Button type="button" onClick={handleConfirm} disabled={isSaving || isLoading || !hasChanges} data-testid="share-confirm">
          {isSaving ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Share2 className="mr-2 h-4 w-4" />}
          Update sharing
        </Button>
      </ResponsiveDialogFooter>
    </ResponsiveDialog>
  );
}
