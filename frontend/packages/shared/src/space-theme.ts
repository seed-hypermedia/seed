import type {HMSpaceTheme, HMThemeFont} from '@seed-hypermedia/client/hm-types'

/** A space theme with every setting decided: the space's own values over the built-in defaults. */
export type ResolvedSpaceTheme = {
  fonts: {heading: HMThemeFont; body: HMThemeFont}
}

export const SPACE_THEME_DEFAULTS: ResolvedSpaceTheme = {fonts: {heading: 'sans', body: 'serif'}}

/** The font stack behind each theme font. */
export const THEME_FONT_STACKS: Readonly<Record<HMThemeFont, string>> = {
  sans: "ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif",
  serif: "ui-serif, Georgia, Cambria, 'Times New Roman', Times, serif",
}

/** The fonts a space can pick, in the order pickers list them. */
export const THEME_FONT_OPTIONS: readonly {value: HMThemeFont; label: string}[] = [
  {value: 'sans', label: 'Sans'},
  {value: 'serif', label: 'Serif'},
]

/** CSS variables a space theme sets on document content. */
export type SpaceThemeCssVars = Partial<Record<'--font-heading' | '--font-body', string>>

/** Merges a space's theme over the defaults. */
export function resolveSpaceTheme(theme: HMSpaceTheme | null | undefined): ResolvedSpaceTheme {
  return {
    fonts: {
      heading: theme?.fonts?.heading ?? SPACE_THEME_DEFAULTS.fonts.heading,
      body: theme?.fonts?.body ?? SPACE_THEME_DEFAULTS.fonts.body,
    },
  }
}

/** The CSS variables for a space's theme. Only settings the space chose become variables. */
export function getSpaceThemeCssVars(theme: HMSpaceTheme | null | undefined): SpaceThemeCssVars {
  const vars: SpaceThemeCssVars = {}
  if (theme?.fonts?.heading) vars['--font-heading'] = THEME_FONT_STACKS[theme.fonts.heading]
  if (theme?.fonts?.body) vars['--font-body'] = THEME_FONT_STACKS[theme.fonts.body]
  return vars
}
