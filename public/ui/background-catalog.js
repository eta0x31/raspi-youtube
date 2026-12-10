// Home-screen background catalog — the ONE list of background modes, categories
// and their search terms. Pure data, no DOM: the settings UI (TV + web) imports it
// for the category pickers, the receiver (src/Backgrounds.js) for the searches.
//
//   photos  stills from the Pexels API (needs a free API key)
//   videos  muted, control-less YouTube videos found with an anonymous search
//
// Each category searches with several terms, so one pick still brings variety.
// `mix` draws from every category of its mode.

export const MIX = 'mix';

export const PHOTO_CATEGORIES = [
  { key: 'street', label: 'Street photography', queries: ['street photography', 'urban street night', 'city life candid'] },
  { key: 'animals', label: 'Animals & wildlife', queries: ['wildlife photography', 'wild animals nature', 'birds wildlife'] },
  { key: 'mountains', label: 'Mountains & landscapes', queries: ['mountain landscape', 'alps panorama', 'valley landscape sunrise'] },
  { key: 'ocean', label: 'Ocean & coast', queries: ['ocean waves', 'coastline aerial', 'beach sunset'] },
  { key: 'forest', label: 'Forest', queries: ['forest landscape', 'misty forest', 'autumn forest path'] },
  { key: 'desert', label: 'Desert', queries: ['desert dunes', 'desert landscape', 'canyon landscape'] },
  { key: 'architecture', label: 'Architecture', queries: ['modern architecture', 'architecture building facade', 'interior architecture'] },
  { key: 'cities', label: 'Cities at night', queries: ['city skyline night', 'city lights night', 'night cityscape'] },
  { key: 'aerial', label: 'Aerial views', queries: ['aerial view landscape', 'drone photography', 'aerial city'] },
  { key: 'stars', label: 'Night sky & stars', queries: ['milky way', 'starry night sky', 'night sky landscape'] },
  { key: 'autumn', label: 'Autumn', queries: ['autumn landscape', 'fall foliage', 'autumn leaves'] },
  { key: 'winter', label: 'Winter & snow', queries: ['winter landscape snow', 'snowy mountains', 'frozen lake'] },
  { key: 'flowers', label: 'Flowers & macro', queries: ['flower macro', 'flower field', 'botanical close up'] },
  { key: 'minimal', label: 'Minimal & abstract', queries: ['minimalist photography', 'abstract background', 'minimal landscape'] },
  { key: 'bw', label: 'Black & white', queries: ['black and white photography', 'black and white landscape', 'monochrome street'] },
];

export const VIDEO_CATEGORIES = [
  { key: 'fireplace', label: 'Fireplace', queries: ['fireplace 4k', 'crackling fireplace 4k', 'cozy fireplace ambience'] },
  { key: 'campfire', label: 'Campfire', queries: ['campfire 4k', 'campfire night 4k', 'bonfire 4k'] },
  { key: 'drone', label: 'Drone flights', queries: ['drone footage 4k', 'aerial drone film 4k', 'drone nature 4k'] },
  { key: 'ocean', label: 'Ocean waves', queries: ['ocean waves 4k', 'beach waves 4k', 'sea waves relaxing 4k'] },
  { key: 'underwater', label: 'Underwater & reefs', queries: ['coral reef 4k', 'underwater 4k', 'ocean life 4k'] },
  { key: 'aquarium', label: 'Aquarium', queries: ['aquarium 4k', 'fish tank 4k', 'jellyfish aquarium 4k'] },
  { key: 'rain', label: 'Rain on the window', queries: ['rain on window 4k', 'rainy window night 4k', 'rain window ambience'] },
  { key: 'storm', label: 'Thunderstorm', queries: ['thunderstorm 4k', 'lightning storm 4k', 'storm clouds timelapse 4k'] },
  { key: 'aurora', label: 'Northern lights', queries: ['northern lights 4k', 'aurora borealis 4k', 'aurora timelapse 4k'] },
  { key: 'space', label: 'Earth from space', queries: ['earth from space 4k', 'iss earth view 4k', 'space ambient 4k'] },
  { key: 'snow', label: 'Snowfall & winter', queries: ['snowfall 4k', 'winter forest snow 4k', 'snowy cabin 4k'] },
  { key: 'waterfalls', label: 'Waterfalls', queries: ['waterfall 4k', 'waterfall nature 4k', 'iceland waterfalls 4k'] },
  { key: 'citywalk', label: 'City walks', queries: ['city walk 4k', 'tokyo walk 4k', 'new york walk 4k'] },
  { key: 'trains', label: 'Train rides', queries: ['train cab ride 4k', 'scenic train ride 4k', 'train journey 4k'] },
  { key: 'timelapse', label: 'City timelapse', queries: ['city timelapse 4k', 'hyperlapse city 4k', 'night city timelapse 4k'] },
];

export const CATEGORIES = { photos: PHOTO_CATEGORIES, videos: VIDEO_CATEGORIES };

/** Picker options for a mode: every category, then "Mix". */
export function categoryOptions(mode) {
  return [...(CATEGORIES[mode] || []).map((c) => ({ label: c.label, value: c.key })), { label: 'Mix', value: MIX }];
}

export const BG_MODE_OPTIONS = [
  { label: 'Photos', value: 'photos' },
  { label: 'Videos', value: 'videos' },
];

// Time per photo / per video before the next one.
export const DURATION_OPTIONS = {
  photos: [
    { label: '15 sec', value: 15 },
    { label: '30 sec', value: 30 },
    { label: '1 min', value: 60 },
    { label: '5 min', value: 300 },
    { label: '10 min', value: 600 },
  ],
  videos: [
    { label: '5 min', value: 300 },
    { label: '10 min', value: 600 },
    { label: '30 min', value: 1800 },
    { label: '1 hour', value: 3600 },
  ],
};

export const BG_DEFAULTS = {
  mode: 'photos',
  photoCategory: 'mountains',
  videoCategory: 'fireplace',
  photoDuration: 60,
  videoDuration: 600,
};

const has = (options, value) => options.some((o) => o.value === value);

/** Any stored `bg` value (also older formats) → a valid one with exactly the current keys. */
export function normalizeBg(bg) {
  const b = bg && typeof bg === 'object' ? bg : {};
  const mode = has(BG_MODE_OPTIONS, b.mode) ? b.mode : BG_DEFAULTS.mode;
  const pick = (options, value, fallback) => (has(options, value) ? value : fallback);
  return {
    mode,
    photoCategory: pick(categoryOptions('photos'), b.photoCategory, BG_DEFAULTS.photoCategory),
    videoCategory: pick(categoryOptions('videos'), b.videoCategory, BG_DEFAULTS.videoCategory),
    photoDuration: pick(DURATION_OPTIONS.photos, b.photoDuration, BG_DEFAULTS.photoDuration),
    videoDuration: pick(DURATION_OPTIONS.videos, b.videoDuration, BG_DEFAULTS.videoDuration),
  };
}
