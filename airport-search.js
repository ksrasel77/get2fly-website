const POPULAR_HUBS = ["BAH", "DAC", "DXB", "DOH", "RUH", "JED", "BOM", "LHR"];
const AIRPORTS_URL = "/airports.json";

let airportsCache = [];
let airportsLoadPromise = null;

async function loadAirports() {
  if (airportsCache.length > 0) return airportsCache;
  if (!airportsLoadPromise) {
    airportsLoadPromise = fetch(AIRPORTS_URL)
      .then((res) => {
        if (!res.ok) throw new Error(`Failed to load ${AIRPORTS_URL} (${res.status})`);
        return res.json();
      })
      .then((list) => {
        airportsCache = Array.isArray(list)
          ? list
              .filter((a) => a && typeof a.iata === "string" && a.iata.trim().length === 3)
              .map((a) => ({
                iata: a.iata.trim().toUpperCase(),
                name: (a.name || "").trim(),
                city: (a.city || "").trim(),
                country: (a.country || "").trim(),
              }))
          : [];
        return airportsCache;
      })
      .catch((err) => {
        airportsLoadPromise = null;
        console.error(err);
        return [];
      });
  }
  return airportsLoadPromise;
}

function getPopularAirports(airports) {
  const byIata = new Map(airports.map((a) => [a.iata, a]));
  return POPULAR_HUBS.map((code) => byIata.get(code)).filter(Boolean);
}

function rankAirports(airports, rawQuery) {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return getPopularAirports(airports).slice(0, 8);

  const exactIata = [];
  const prefixIataOrCity = [];
  const otherMatches = [];

  for (const airport of airports) {
    const iataLower = airport.iata.toLowerCase();
    const cityLower = airport.city.toLowerCase();
    const nameLower = airport.name.toLowerCase();
    const countryLower = airport.country.toLowerCase();

    if (iataLower === q) {
      exactIata.push(airport);
    } else if (iataLower.startsWith(q) || cityLower.startsWith(q)) {
      prefixIataOrCity.push(airport);
    } else if (
      nameLower.includes(q) ||
      cityLower.includes(q) ||
      countryLower.includes(q) ||
      iataLower.includes(q)
    ) {
      otherMatches.push(airport);
    }
  }

  return [...exactIata, ...prefixIataOrCity, ...otherMatches].slice(0, 10);
}

function attachRoutePicker({ boxEl, cityEl, airportEl, stateKey }) {
  if (!boxEl || !cityEl || !airportEl) return;

  const pickerWrap = document.createElement("div");
  pickerWrap.className = "airport-picker-wrap";
  pickerWrap.hidden = true;
  pickerWrap.style.marginTop = "8px";
  pickerWrap.addEventListener("click", (e) => e.stopPropagation());

  const inputEl = document.createElement("input");
  inputEl.type = "text";
  inputEl.className = "airport-search-input";
  inputEl.placeholder = "Type city, airport, or IATA (e.g. BAH, DAC)";
  inputEl.autocomplete = "off";
  inputEl.style.cssText =
    "width:100%;padding:8px 10px;border-radius:8px;border:1px solid var(--border-color,#cbd5e1);font-size:0.9rem;";

  const dropdownEl = document.createElement("div");
  dropdownEl.className = "airport-dropdown-list";
  dropdownEl.setAttribute("role", "listbox");
  dropdownEl.hidden = true;
  dropdownEl.style.cssText =
    "margin-top:6px;max-height:220px;overflow-y:auto;background:#fff;border:1px solid var(--border-color,#cbd5e1);border-radius:8px;box-shadow:0 8px 20px rgba(0,0,0,0.12);z-index:50;position:relative;";

  pickerWrap.append(inputEl, dropdownEl);
  boxEl.appendChild(pickerWrap);

  function closePicker() {
    pickerWrap.hidden = true;
    dropdownEl.hidden = true;
    inputEl.value = "";
  }

  function applyAirport(airport) {
    cityEl.textContent = airport.city || airport.iata;
    airportEl.textContent = `${airport.iata}, ${airport.name}`;
    if (typeof searchState === "object" && searchState) {
      searchState[stateKey] = {
        iata: airport.iata,
        city: airport.city,
        airport: airport.name,
        country: airport.country,
      };
    }
    closePicker();
  }

  function renderList(matches, isPopular) {
    dropdownEl.innerHTML = "";
    if (!matches.length) {
      const empty = document.createElement("div");
      empty.textContent = "No matching airports found";
      empty.style.cssText = "padding:8px 10px;font-size:0.85rem;color:#64748b;";
      dropdownEl.appendChild(empty);
      dropdownEl.hidden = false;
      return;
    }

    const title = document.createElement("div");
    title.textContent = isPopular ? "Popular Airports" : "Matching Airports";
    title.style.cssText =
      "padding:6px 10px;font-size:0.75rem;font-weight:700;color:#64748b;border-bottom:1px solid #f1f5f9;";
    dropdownEl.appendChild(title);

    matches.forEach((airport) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.style.cssText =
        "display:block;width:100%;text-align:left;padding:8px 10px;border:0;background:transparent;cursor:pointer;font-size:0.85rem;";
      btn.innerHTML = `<strong>${airport.iata}</strong> — ${airport.city}, ${airport.country} <span style="color:#64748b;">(${airport.name})</span>`;
      btn.addEventListener("mousedown", (e) => {
        e.preventDefault();
        applyAirport(airport);
      });
      dropdownEl.appendChild(btn);
    });

    dropdownEl.hidden = false;
  }

  async function refresh() {
    const airports = await loadAirports();
    const q = inputEl.value.trim();
    renderList(rankAirports(airports, q), q.length === 0);
  }

  boxEl.addEventListener("click", async () => {
    const willOpen = pickerWrap.hidden;
    closePicker();
    if (willOpen) {
      pickerWrap.hidden = false;
      await refresh();
      inputEl.focus();
    }
  });

  inputEl.addEventListener("input", refresh);
  inputEl.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closePicker();
  });

  document.addEventListener("click", (e) => {
    if (!boxEl.contains(e.target)) closePicker();
  });
}

document.addEventListener("DOMContentLoaded", () => {
  loadAirports();
  attachRoutePicker({
    boxEl: document.getElementById("origin-box"),
    cityEl: document.getElementById("origin-city-display"),
    airportEl: document.getElementById("origin-airport-display"),
    stateKey: "origin",
  });
  attachRoutePicker({
    boxEl: document.getElementById("dest-box"),
    cityEl: document.getElementById("dest-city-display"),
    airportEl: document.getElementById("dest-airport-display"),
    stateKey: "destination",
  });
});