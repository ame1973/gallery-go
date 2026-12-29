import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { FormattedMessage } from 'react-intl';
import { APIError } from '../auth/api';
import type { User } from '../auth/api';
import { useSessionMasked } from '../auth/session-mask';
import { previewURL } from './api';
import type { PreviewPurpose } from './api';
import { useRevalidateReadIdentity } from './common';

export function Preview({
  mediaID,
  user,
  revision,
  purpose = 'thumbnail',
  alt = '',
  onAccessLost,
  onImageError,
  onImageLoad,
  onRetry,
}: {
  mediaID: string | null;
  user: User;
  revision?: string | null;
  purpose?: PreviewPurpose;
  alt?: string;
  onAccessLost?: (error: APIError) => void;
  onImageError?: (url: string) => void;
  onImageLoad?: () => void;
  onRetry?: () => void;
}) {
  const element = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(() => typeof IntersectionObserver === 'undefined');
  const [failedURL, setFailedURL] = useState<string | null>(null);
  useEffect(() => {
    const target = element.current;
    if (!target || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: '200px' },
    );
    observer.observe(target);
    return () => observer.disconnect();
  }, []);

  const masked = useSessionMasked();
  const preview = useQuery({
    queryKey: [user.id, user.scope_id, 'preview', mediaID, { revision, purpose }],
    queryFn: ({ signal }) => previewURL(user, mediaID!, signal, revision, purpose),
    enabled: !masked && visible && mediaID !== null && revision !== null,
    staleTime: 0,
    gcTime: 0,
    retry: false,
    networkMode: 'always',
    refetchOnReconnect: true,
  });
  useRevalidateReadIdentity(preview.error);
  const denial =
    preview.error instanceof APIError &&
    [
      'NOT_FOUND',
      'UNAUTHENTICATED',
      'FORBIDDEN',
      'VERSION_CONFLICT',
      'READ_CONTEXT_MISMATCH',
    ].includes(preview.error.code)
      ? preview.error
      : null;
  useEffect(() => {
    if (denial) onAccessLost?.(denial);
  }, [onAccessLost, denial]);
  // A variant lookup started before the tab was hidden may still complete.
  const url =
    !masked && revision !== null && !preview.isError && !preview.isFetching ? preview.data : null;
  const failed = preview.isError || (url != null && failedURL === url);
  const canRetry =
    onRetry &&
    revision !== null &&
    !denial &&
    !preview.isPending &&
    !preview.isFetching &&
    (!url || failed);
  return (
    <>
      <div className="gallery-preview" ref={element}>
        {url && failedURL !== url ? (
          <img
            alt={alt}
            src={url}
            loading="lazy"
            decoding="async"
            referrerPolicy="no-referrer"
            onLoad={onImageLoad}
            onError={() => {
              setFailedURL(url);
              onImageError?.(url);
            }}
          />
        ) : (
          <span>
            <FormattedMessage
              id={preview.isFetching ? 'library.loadingPreview' : 'library.noPreview'}
            />
          </span>
        )}
      </div>
      {canRetry && (
        <>
          {failed && (
            <p role="status">
              <FormattedMessage id="media.previewFailed" />
            </p>
          )}
          <button className="button button-secondary" type="button" onClick={onRetry}>
            <FormattedMessage id={failed ? 'media.retryPreview' : 'media.checkPreview'} />
          </button>
        </>
      )}
    </>
  );
}
