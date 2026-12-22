import { useI18n } from '@renderer/plugins/i18n'
import { sourceNames } from '@renderer/store'
import { qualityTier } from '@renderer/store/search/music/groups'

export const tiers = ['standard', 'high', 'lossless', 'hires'] as const
export const sourceName = (source: LX.OnlineSource) => sourceNames.value[source]
export const sourcePanelId = (index: number) => 'search-releases-' + index

export default function useSourceLabels() {
  const t = useI18n()
  const tierName = (tier: typeof tiers[number]) => tier === 'hires' ? 'Hi-Res' : t(`search__${tier}` as const)
  const qualityName = (quality?: LX.Quality) => quality ? tierName(qualityTier(quality)) : t('search__browse_only')
  return { tierName, qualityName }
}
