declare module 'orga-build:content' {
	export interface ContentEntry {
		id: string
		slug: string
		path: string
		filePath: string
		ext: 'org' | 'tsx' | 'jsx'
		data: Record<string, unknown>
		/** What a custom site's `ctx.scan()` `extend` added to the page's `.org` file */
		extra?: Record<string, unknown>
	}

	/**
	 * The configured `site` (absolute URL, no trailing slash), or `undefined`.
	 * A page's absolute URL is `site + page.slug`.
	 */
	export const site: string | undefined

	/**
	 * Get all content entries matching a path pattern
	 * @param path - Optional path prefix to filter by (e.g., 'writing', 'content/writing/2025')
	 * @param filter - Optional filter function to further refine results
	 * @returns Array of matching content entries
	 */
	export function getPages(
		path?: string,
		filter?: (entry: ContentEntry) => boolean
	): ContentEntry[]

	/**
	 * Get a single content entry by id or slug
	 * @param idOrSlug - The id or slug of the entry to find
	 * @param path - Optional path prefix to search within
	 * @returns The matching content entry or undefined
	 */
	export function getPage(
		idOrSlug: string,
		path?: string
	): ContentEntry | undefined

	/**
	 * Get multiple content entries by reference
	 * @param refs - Array of references with id and optional path
	 * @returns Array of matching content entries (may include undefined)
	 */
	export function getEntries(
		refs: Array<{ path?: string; id: string }>
	): Array<ContentEntry | undefined>

	/**
	 * Get the entries of a collection a custom site names in `resolve()`,
	 * in its order; for any other name, `getPages(name, filter)`
	 * @param name - A collection name, or a path prefix as for `getPages`
	 * @param filter - Optional filter function to further refine results
	 * @returns Array of matching content entries
	 */
	export function getCollection(
		name?: string,
		filter?: (entry: ContentEntry) => boolean
	): ContentEntry[]

	/**
	 * Alias for getPage
	 */
	export const getEntry: typeof getPage
}
