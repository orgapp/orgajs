import './fallback.css'

/**
 * orga-build's readable view, for `.org` pages a custom site gives no view.
 * Only this module imports its CSS, so sites with their own views ship none.
 *
 * @param {{ title?: unknown, children?: import('react').ReactNode }} props
 */
export default function Fallback({ title, children }) {
	return (
		<main className="orga-fallback">
			{typeof title === 'string' && title && <h1>{title}</h1>}
			{children}
		</main>
	)
}
