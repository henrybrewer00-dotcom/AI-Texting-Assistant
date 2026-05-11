// Lafayette CA 94549 default; pass {lat, lon} to override
async function getWeather(opts = {}) {
  const lat = opts.lat ?? 37.8858;
  const lon = opts.lon ?? -122.1180;
  const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m,relative_humidity_2m,precipitation,weather_code,wind_speed_10m&hourly=temperature_2m,precipitation_probability,weather_code&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum,precipitation_probability_max,wind_speed_10m_max,sunrise,sunset&temperature_unit=fahrenheit&wind_speed_unit=mph&precipitation_unit=inch&timezone=America/Los_Angeles&forecast_days=2`;
  return fetch(url).then(r => r.json());
}

function summarizeWeather(d) {
  if (!d || !d.current) return 'Weather data unavailable.';
  const wc = d.current.weather_code;
  const codeMap = {
    0:'clear', 1:'mostly clear', 2:'partly cloudy', 3:'overcast',
    45:'fog', 48:'fog',
    51:'light drizzle', 53:'drizzle', 55:'heavy drizzle',
    61:'light rain', 63:'rain', 65:'heavy rain',
    66:'freezing rain', 67:'freezing rain',
    71:'light snow', 73:'snow', 75:'heavy snow',
    77:'snow grains',
    80:'light showers', 81:'showers', 82:'heavy showers',
    85:'snow showers', 86:'heavy snow showers',
    95:'thunderstorm', 96:'thunderstorm w/ hail', 99:'thunderstorm w/ hail',
  };
  const cond = codeMap[wc] || `weather code ${wc}`;
  const today = d.daily;
  const high = Math.round(today.temperature_2m_max[0]);
  const low = Math.round(today.temperature_2m_min[0]);
  const rainProb = today.precipitation_probability_max[0];
  const wind = Math.round(today.wind_speed_10m_max[0]);
  const cur = Math.round(d.current.temperature_2m);
  return `${cond}, currently ${cur}°F. Today ${low}°-${high}°F. ${rainProb}% chance of rain. Wind up to ${wind} mph.`;
}

module.exports = { getWeather, summarizeWeather };
