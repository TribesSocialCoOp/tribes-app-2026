"use client";

import React from 'react';
import { CommentCard } from '@/components/content/comment-card';
import type { DiscussionComment } from '@/lib/types';
import type { PostKeyContext } from '@/lib/crypto/post-content-key';

interface PostCommentCardProps {
  comment: DiscussionComment;
  postId: string;
  level?: number;
  currentUserId?: string | null;
  postAuthorId?: string;
  onCommentAdded: (newReply?: DiscussionComment) => void;
  tribeId?: string;
  isPublic?: boolean;
  keyContext?: PostKeyContext;
}

/**
 * Wrapper for the shared interactive CommentCard.
 * Standardizes comment behavior across feed and post-detail views.
 */
export const PostCommentCard: React.FC<PostCommentCardProps> = (props) => {
  return <CommentCard {...props} />;
};
