export async function onRequestGet({ request }) {
  const cf = request.cf || {};

  const geo = {
    country: cf.country || "",
    region: cf.region || "",
    city: cf.city || "",
    latitude: cf.latitude ? Number(cf.latitude) : null,
    longitude: cf.longitude ? Number(cf.longitude) : null,
  };

  return new Response(JSON.stringify(geo), {
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
  });
}