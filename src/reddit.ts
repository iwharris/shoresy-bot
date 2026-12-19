/**
 * A small Reddit API client covering only the calls this bot makes.
 *
 * Replaces snoowrap, which depends on the deprecated `request` package (no fixed version exists for its advisories).
 * Uses the global `fetch` built into Node.js 18+.
 */

export interface RedditClientOptions {
    userAgent: string;
    clientId?: string;
    clientSecret?: string;
    username?: string;
    password?: string;
}

/** The fields of a Reddit "thing" (comment or submission) that the bot reads. */
export interface RedditThing {
    /** ID without the type prefix, e.g. "abc123" */
    id: string;
    /** Fullname with the type prefix, e.g. "t1_abc123" */
    name: string;
    /** Author's username, or "[deleted]" */
    author: string;
    author_fullname?: string;
    /** Comment text (comments only) */
    body?: string;
    /** Fullname of the parent comment or submission (comments only) */
    parent_id?: string;
    /** Fullname of the submission the comment belongs to (comments only) */
    link_id?: string;
    created_utc: number;
}

interface Listing<T> {
    kind: 'Listing';
    data: { children: { kind: string; data: T & { replies?: Listing<T> | '' } }[] };
}

type Params = Record<string, string | number>;

/** Server errors that are retried with exponential backoff (the same set snoowrap retried). */
const RETRY_STATUS_CODES = [502, 503, 504, 522];
const MAX_ATTEMPTS = 3;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class RedditClient {
    private accessToken?: string;
    private tokenExpiresAt = 0;
    private ratelimitRemaining = Infinity;
    private ratelimitResetAt = 0;

    constructor(
        private readonly options: RedditClientOptions,
        private readonly apiBaseUrl = 'https://oauth.reddit.com',
        private readonly authBaseUrl = 'https://www.reddit.com'
    ) {}

    /** Gets the authenticated account. */
    async getMe(): Promise<{ name: string }> {
        return this.request('GET', '/api/v1/me');
    }

    /** Gets the newest comments in a subreddit (Reddit's default page size of 25). */
    async getNewComments(subredditName: string): Promise<RedditThing[]> {
        const listing = await this.request<Listing<RedditThing>>(
            'GET',
            `/r/${encodeURIComponent(subredditName)}/comments`
        );
        return listing.data.children.map((child) => child.data);
    }

    /** Fetches a comment or submission by its fullname (e.g. "t1_abc123" or "t3_abc123"). */
    async getThing(fullname: string): Promise<RedditThing> {
        const listing = await this.request<Listing<RedditThing>>('GET', '/api/info', { id: fullname });
        const thing = listing.data.children[0];
        if (!thing) {
            throw new Error(`Reddit returned nothing for ${fullname}`);
        }
        return thing.data;
    }

    /** Fetches the direct replies to a comment. */
    async getReplies(comment: RedditThing): Promise<RedditThing[]> {
        if (!comment.link_id) {
            throw new Error(`Comment ${comment.name} has no link_id`);
        }
        const [, comments] = await this.request<[Listing<RedditThing>, Listing<RedditThing>]>(
            'GET',
            `/comments/${stripPrefix(comment.link_id)}`,
            { comment: comment.id, depth: 2, limit: 100 }
        );
        const focal = comments.data.children.find((child) => child.data.name === comment.name);
        const replies = focal && focal.data.replies;
        if (!replies) {
            return [];
        }
        // "more" stubs have no author; only real comments (kind t1) are returned
        return replies.data.children.filter((child) => child.kind === 't1').map((child) => child.data);
    }

    /** Upvotes a comment or submission. */
    async upvote(fullname: string): Promise<void> {
        await this.request('POST', '/api/vote', { id: fullname, dir: 1 });
    }

    /** Replies to a comment or submission with markdown text. */
    async reply(fullname: string, text: string): Promise<void> {
        const response = await this.request<{ json?: { errors?: unknown[][] } }>('POST', '/api/comment', {
            api_type: 'json',
            thing_id: fullname,
            text,
        });
        const errors = (response.json && response.json.errors) || [];
        if (errors.length > 0) {
            throw new Error(`Reddit rejected the reply to ${fullname}: ${JSON.stringify(errors)}`);
        }
    }

    private async request<T = unknown>(method: 'GET' | 'POST', path: string, params: Params = {}): Promise<T> {
        // raw_json=1 returns text without HTML entity escaping (snoowrap sent it on every request)
        const query = new URLSearchParams({ raw_json: '1' });
        const form = new URLSearchParams();
        for (const [key, value] of Object.entries(params)) {
            (method === 'GET' ? query : form).set(key, String(value));
        }
        const url = `${this.apiBaseUrl}${path}?${query}`;

        for (let attempt = 1; ; attempt++) {
            await this.awaitRatelimit();
            const token = await this.getAccessToken();
            const response = await fetch(url, {
                method,
                headers: {
                    Authorization: `bearer ${token}`,
                    'User-Agent': this.options.userAgent,
                    ...(method === 'POST' ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
                },
                body: method === 'POST' ? form.toString() : undefined,
            });
            this.trackRatelimit(response);

            if (response.status === 401 && attempt < MAX_ATTEMPTS) {
                // Token expired or was revoked: get a new one and try again
                this.accessToken = undefined;
                continue;
            }
            if (RETRY_STATUS_CODES.includes(response.status) && attempt < MAX_ATTEMPTS) {
                await sleep((2 ** attempt + Math.random() - 0.3) * 1000);
                continue;
            }
            if (!response.ok) {
                throw new Error(`Reddit returned ${response.status} ${response.statusText} for ${method} ${path}`);
            }
            return (await response.json()) as T;
        }
    }

    private async getAccessToken(): Promise<string> {
        if (this.accessToken && Date.now() < this.tokenExpiresAt) {
            return this.accessToken;
        }
        const { clientId = '', clientSecret = '', username = '', password = '', userAgent } = this.options;
        const response = await fetch(`${this.authBaseUrl}/api/v1/access_token`, {
            method: 'POST',
            headers: {
                Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`,
                'User-Agent': userAgent,
                'Content-Type': 'application/x-www-form-urlencoded',
            },
            body: new URLSearchParams({ grant_type: 'password', username, password }).toString(),
        });
        if (!response.ok) {
            throw new Error(`Reddit returned ${response.status} ${response.statusText} when getting an access token`);
        }
        const tokenInfo = (await response.json()) as {
            access_token?: string;
            expires_in?: number;
            error?: string;
            error_description?: string;
        };
        if (tokenInfo.error === 'invalid_grant') {
            throw new Error('"Invalid grant" error returned from reddit. (You might have incorrect credentials.)');
        }
        if (tokenInfo.error || !tokenInfo.access_token) {
            const detail = tokenInfo.error_description ? `: ${tokenInfo.error_description}` : '';
            throw new Error(`Reddit returned an error: ${tokenInfo.error || 'no access token'}${detail}`);
        }
        this.accessToken = tokenInfo.access_token;
        this.tokenExpiresAt = Date.now() + (tokenInfo.expires_in || 3600) * 1000;
        return this.accessToken;
    }

    private trackRatelimit(response: Response): void {
        const remaining = response.headers.get('x-ratelimit-remaining');
        const reset = response.headers.get('x-ratelimit-reset');
        if (remaining !== null && reset !== null) {
            this.ratelimitRemaining = Number(remaining);
            this.ratelimitResetAt = Date.now() + Number(reset) * 1000;
        }
    }

    /** Waits for the ratelimit window to reset if it is used up (snoowrap's continueAfterRatelimitError behaviour). */
    private async awaitRatelimit(): Promise<void> {
        const wait = this.ratelimitResetAt - Date.now();
        if (this.ratelimitRemaining < 1 && wait > 0) {
            await sleep(wait);
        }
    }
}

function stripPrefix(fullname: string): string {
    return fullname.replace(/^t\d_/, '');
}
