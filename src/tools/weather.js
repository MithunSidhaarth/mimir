const WMO = {
  0: 'clear sky', 1: 'mostly clear', 2: 'partly cloudy', 3: 'overcast',
  45: 'fog', 48: 'freezing fog', 51: 'light drizzle', 53: 'drizzle', 55: 'heavy drizzle',
  61: 'light rain', 63: 'rain', 65: 'heavy rain', 66: 'freezing rain', 67: 'freezing rain',
  71: 'light snow', 73: 'snow', 75: 'heavy snow', 77: 'snow grains',
  80: 'light showers', 81: 'showers', 82: 'violent showers',
  85: 'snow showers', 86: 'heavy snow showers',
  95: 'thunderstorm', 96: 'thunderstorm with hail', 99: 'thunderstorm with heavy hail',
};

async function getJson(url) {
  const res = await fetch(url, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`weather upstream ${res.status}`);
  return res.json();
}

export const weather = {
  name: 'weather',
  description: 'Current conditions and today\'s forecast for a city. Defaults to the user\'s city. No API key needed (Open-Meteo).',
  parameters: {
    type: 'object',
    properties: {
      city: { type: 'string', description: 'City name, for example "Bengaluru". Defaults to the user\'s city.' },
    },
  },
  run: async (args, ctx) => {
    const city = (args.city || ctx.city || 'Bengaluru').trim();
    const geo = await getJson(
      `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(city)}&count=1&language=en&format=json`,
    );
    const place = geo.results && geo.results[0];
    if (!place) return { error: `could not find a place called ${city}` };

    const forecast = await getJson(
      'https://api.open-meteo.com/v1/forecast' +
        `?latitude=${place.latitude}&longitude=${place.longitude}` +
        '&current=temperature_2m,relative_humidity_2m,apparent_temperature,precipitation,weather_code' +
        '&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max,weather_code' +
        `&timezone=${encodeURIComponent(ctx.timeZone)}&forecast_days=2`,
    );
    const current = forecast.current || {};
    const daily = forecast.daily || {};
    const todayCode = daily.weather_code ? daily.weather_code[0] : current.weather_code;
    return {
      place: [place.name, place.admin1, place.country].filter(Boolean).join(', '),
      now: {
        temp_c: current.temperature_2m,
        feels_like_c: current.apparent_temperature,
        humidity: current.relative_humidity_2m,
        rain_mm: current.precipitation,
        conditions: WMO[current.weather_code] || 'unknown',
      },
      today: {
        high_c: daily.temperature_2m_max ? daily.temperature_2m_max[0] : null,
        low_c: daily.temperature_2m_min ? daily.temperature_2m_min[0] : null,
        rain_chance: daily.precipitation_probability_max ? daily.precipitation_probability_max[0] : null,
        conditions: WMO[todayCode] || 'unknown',
      },
      tomorrow: daily.temperature_2m_max && daily.temperature_2m_max[1] !== undefined
        ? {
            high_c: daily.temperature_2m_max[1],
            low_c: daily.temperature_2m_min[1],
            rain_chance: daily.precipitation_probability_max[1],
            conditions: WMO[daily.weather_code[1]] || 'unknown',
          }
        : null,
    };
  },
};
