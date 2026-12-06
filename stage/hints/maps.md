# Google Maps (com.google.android.apps.maps)

- **Main screen:** the search box at the top is a field described "Search here". To its right are a microphone ("Voice search") and the account picture. Below it is a row of chips ("Restaurants", "Coffee", "Groceries", "Home"). The bottom tabs are "Explore", "You" (its description may add "New updates in You") and "Contribute".
- **Find a place:** tap "Search here" → `type` the search, such as "coffee near me" → `key enter`. A list of results slides up from the bottom. Each row has the name, rating, distance and whether it's open.
- **Open a place:** tap its name. A sheet shows its details with buttons "Directions", "Start", "Call", "Save" and "Share". The address and opening hours are further down; `swipe up` on the sheet to read them.
- **Directions:** on a place's sheet, tap "Directions" → pick the travel mode from the row of tabs ("Driving", "Transit", "Walking") → the route and time show at the bottom. Only tap "Start" if the user asked to be navigated there. "Directions to X" means this route preview, not navigation. The preview (checked on the S21) shows "Your location", the destination, travel modes described like "Driving mode: 1 minute", and "Start", which you leave alone.
- **The nearest one** (checked on the S21): search for it ("Tim Hortons near me"). The chips above the results start with "Relevance": batch tapping "Relevance" and then tapping "Distance" (`n: -1, target_text: "Distance"`) in one turn, since "Relevance" always opens the "Sort by" sheet with "Distance". Each row shows the name, the kind ("Coffee shop"), the distance ("0.5 mi" or "550 m"), the address and the hours, plus its own "Directions" button. An ad marked "Sponsored" (with "About this ad") can come first, for another brand: skip it. Tap the nearest row's name, and wait for its sheet to show before saying it's open.
- **Loading:** right after Maps opens it can show only a splash with no labels for a second or two. Wait for it; don't tap anything.
- **Back to the map:** `key back` closes a place, then clears the search. One more `key back` leaves Maps.

## What goes wrong

- The map itself is one big view with no labels. Never tap the map. Work with the search box, the chips and the results list.
- The results list starts half open. `swipe up` on it to see more rows, `swipe down` to see the map.
- Results marked "Sponsored" or "Ad" come first. Skip them unless the user named that place.
- Location prompts ("Turn on location accuracy", "Allow Maps to access this device's location?"): tap "While using the app" or "No thanks". Never change other settings.
- If the user said a place name, check the result's name and area match it before giving directions or calling.
