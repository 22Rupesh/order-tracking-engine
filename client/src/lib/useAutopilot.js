import { useEffect, useRef, useState } from 'react';
import { apiUrl } from './api.js';

const TICK_MS = 1400;
const HEARTBEAT_MS = 12000;

async function call(path, { token, method = 'GET', body } = {}) {
  const headers = { Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  try {
    const res = await fetch(apiUrl(path), {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    return { ok: res.ok, status: res.status, data };
  } catch (err) {
    return { ok: false, status: 0, data: null, error: err };
  }
}

/**
 * Demo autopilot: drives the restaurant + eval riders entirely in the browser
 * using the public API, exactly like real clients would.
 *
 *   ACCEPTED  -> restaurant marks READY (dispatch starts)
 *   READY     -> an eval rider polls offers, accepts, gets assigned
 *   READY     -> assigned rider streams location pings and marks PICKED_UP
 *   PICKED_UP -> keeps streaming location until DELIVERED
 *
 * It also sends periodic heartbeats for idle demo riders so the server's
 * offline sweeper (RIDER_OFFLINE_SECONDS=60) keeps them dispatchable while the
 * page stays open.
 *
 * @param {{
 *   enabled: boolean,
 *   orderId: string | null,
 *   customerToken: string | null,
 *   kitchen: { near: {lat:number,lng:number}, restaurantToken: string, riders: Array<{id:string,token:string}> } | null,
 *   onRefresh?: () => void,
 *   log?: (text: string, kind?: string) => void,
 * }} args
 */
export function useAutopilot({ enabled, orderId, customerToken, kitchen, onRefresh, log }) {
  const [phase, setPhase] = useState('idle');
  const latestRef = useRef({ onRefresh, log });
  latestRef.current = { onRefresh, log };
  const assignedRiderRef = useRef(null);

  // Keep idle demo riders "online" (Redis GEO heartbeat) while the kitchen exists.
  useEffect(() => {
    if (!kitchen || !Array.isArray(kitchen.riders) || kitchen.riders.length === 0) return undefined;
    let cancelled = false;

    const beat = async () => {
      for (let i = 0; i < kitchen.riders.length; i += 1) {
        if (cancelled) return;
        const rider = kitchen.riders[i];
        if (!rider || rider.id === assignedRiderRef.current) continue;
        const lat = kitchen.near.lat + (i % 2 === 0 ? 1 : -1) * (0.0005 + i * 0.00025);
        const lng = kitchen.near.lng + (i % 3 === 0 ? -1 : 1) * (0.0004 + i * 0.0002);
        await call(`/api/riders/${rider.id}/location`, {
          token: rider.token,
          method: 'POST',
          body: { lat, lng, heading: 0, speed_kmh: 0 },
        });
      }
    };

    const first = setTimeout(beat, 1500);
    const interval = setInterval(beat, HEARTBEAT_MS);
    return () => {
      cancelled = true;
      clearTimeout(first);
      clearInterval(interval);
    };
  }, [kitchen]);

  // Order state machine driven by the "demo staff".
  useEffect(() => {
    if (!enabled) {
      setPhase('paused');
      return undefined;
    }
    if (!orderId || !customerToken || !kitchen?.restaurantToken || !Array.isArray(kitchen.riders)) {
      setPhase('idle');
      return undefined;
    }

    let cancelled = false;
    let timer = null;
    let busy = false;
    const kitchenLocal = kitchen;
    const flags = {
      readyAttemptAt: 0,
      readyLogged: false,
      pickAttemptAt: 0,
      deliverAttemptAt: 0,
      deliverLogged: false,
      moveT: 0,
      start: null,
      riderId: null,
      errorLogged: new Set(),
    };

    setPhase('watching');
    assignedRiderRef.current = null;

    const logErrorOnce = (key, text) => {
      if (flags.errorLogged.has(key)) return;
      flags.errorLogged.add(key);
      latestRef.current.log?.(text, 'error');
    };

    const tick = async () => {
      if (cancelled || busy) return;
      busy = true;
      let terminal = false;
      try {
        const res = await call(`/api/orders/${orderId}`, { token: customerToken });
        if (cancelled) return;
        if (!res.ok) {
          if (res.status === 401 || res.status === 403 || res.status === 404) {
            logErrorOnce(
              `order-${res.status}`,
              `Autopilot stopped: ${res.data?.error?.message || 'order unavailable'}`
            );
            terminal = true;
          }
          return;
        }
        const order = res.data;
        assignedRiderRef.current = order.assigned_rider_id || null;

        if (order.status === 'CANCELLED') {
          setPhase('cancelled');
          terminal = true;
          return;
        }
        if (order.status === 'DELIVERED') {
          if (!flags.deliverLogged) {
            flags.deliverLogged = true;
            latestRef.current.log?.('Order delivered — autopilot complete. Bon appétit! 🎉', 'success');
          }
          setPhase('completed');
          terminal = true;
          return;
        }
        if (order.status === 'PLACED' && order.payment_status !== 'PAID') {
          setPhase('waiting-payment');
          return;
        }

        // 1) Restaurant accepts/prepares for ~2s, then marks READY -> dispatch job.
        if (order.status === 'ACCEPTED') {
          const acceptedAt = order.accepted_at ? new Date(order.accepted_at).getTime() : 0;
          const elapsed = Date.now() - (Number.isFinite(acceptedAt) ? acceptedAt : 0);
          if (elapsed >= 1800 && Date.now() - flags.readyAttemptAt >= 1500) {
            flags.readyAttemptAt = Date.now();
            const readyRes = await call(`/api/orders/${orderId}/status`, {
              token: kitchenLocal.restaurantToken,
              method: 'POST',
              body: { status: 'READY' },
            });
            if (cancelled) return;
            if (readyRes.ok) {
              if (!flags.readyLogged) {
                flags.readyLogged = true;
                latestRef.current.log?.(
                  'Kitchen marked the order READY — BullMQ dispatch job enqueued.',
                  'kitchen'
                );
              }
              setPhase('dispatching');
              latestRef.current.onRefresh?.();
            } else if (readyRes.status !== 409) {
              logErrorOnce(
                `ready-${readyRes.status}`,
                `Kitchen could not mark READY: ${readyRes.data?.error?.message || readyRes.status}`
              );
            }
          } else {
            setPhase('kitchen-preparing');
          }
          return;
        }

        // 2) Riders poll their offers; the first one to accept gets the order.
        if (order.status === 'READY' && !order.assigned_rider_id) {
          setPhase('dispatching');
          for (const rider of kitchenLocal.riders) {
            if (cancelled) return;
            const offersRes = await call(`/api/riders/${rider.id}/offers`, { token: rider.token });
            if (cancelled) return;
            if (!offersRes.ok) continue;
            const offers = offersRes.data?.offers || [];
            const offer = offers.find((item) => item.order_id === orderId);
            if (!offer) continue;
            const acceptRes = await call(
              `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`,
              { token: rider.token, method: 'POST' }
            );
            if (cancelled) return;
            if (acceptRes.ok) {
              const accepted = acceptRes.data || {};
              assignedRiderRef.current = rider.id;
              latestRef.current.log?.(
                `Rider …${String(rider.id).slice(-4)} accepted the offer${
                  accepted.batched ? ' (batched route)' : ''
                } — you're matched!`,
                'rider'
              );
              setPhase('rider-assigned');
              latestRef.current.onRefresh?.();
              return;
            }
            // 409 capacity / already resolved or 410 expired -> next tick retries.
          }
          return;
        }

        // 3) Assigned rider streams movement and completes pickup + delivery.
        if ((order.status === 'READY' || order.status === 'PICKED_UP') && order.assigned_rider_id) {
          const rider = kitchenLocal.riders.find((item) => item.id === order.assigned_rider_id);
          if (!rider) {
            logErrorOnce(
              'foreign-rider',
              'The assigned rider is not part of this demo kitchen, so autopilot cannot move them.'
            );
            return;
          }
          const dropoffRaw = order.dropoff || order.delivery_address || {};
          const dropLat = Number(dropoffRaw.lat);
          const dropLng = Number(dropoffRaw.lng);
          if (!Number.isFinite(dropLat) || !Number.isFinite(dropLng)) return;

          if (flags.riderId !== order.assigned_rider_id) {
            flags.riderId = order.assigned_rider_id;
            flags.moveT = 0;
            flags.pickAttemptAt = 0;
            flags.deliverAttemptAt = 0;
            const loc = order.rider_location;
            const hasLoc =
              loc && Number.isFinite(Number(loc.lat)) && Number.isFinite(Number(loc.lng));
            flags.start = hasLoc
              ? { lat: Number(loc.lat), lng: Number(loc.lng) }
              : { lat: kitchenLocal.near.lat, lng: kitchenLocal.near.lng };
            latestRef.current.log?.(
              `Rider …${String(rider.id).slice(-4)} is on the move with your order.`,
              'rider'
            );
          }

          const start = flags.start || { lat: kitchenLocal.near.lat, lng: kitchenLocal.near.lng };
          flags.moveT = Math.min(1, flags.moveT + 0.075);
          const t = flags.moveT;
          const lat = start.lat + (dropLat - start.lat) * t;
          const lng = start.lng + (dropLng - start.lng) * t;
          const heading =
            ((Math.atan2(dropLng - start.lng, dropLat - start.lat) * 180) / Math.PI + 360) % 360;

          const ping = await call(`/api/riders/${rider.id}/location`, {
            token: rider.token,
            method: 'POST',
            body: {
              lat: Number(lat.toFixed(6)),
              lng: Number(lng.toFixed(6)),
              heading: Math.round(heading),
              speed_kmh: order.status === 'PICKED_UP' ? 24 : 18,
            },
          });
          if (cancelled) return;
          if (!ping.ok && ping.status !== 429) {
            logErrorOnce(
              `loc-${ping.status}`,
              `Location ping failed: ${ping.data?.error?.message || ping.status}`
            );
          }

          if (order.status === 'READY') {
            setPhase(flags.moveT >= 0.18 ? 'rider-to-kitchen' : 'rider-assigned');
            if (flags.moveT >= 0.24 && Date.now() - flags.pickAttemptAt >= 1200) {
              flags.pickAttemptAt = Date.now();
              const pickRes = await call(`/api/orders/${orderId}/status`, {
                token: rider.token,
                method: 'POST',
                body: { status: 'PICKED_UP' },
              });
              if (cancelled) return;
              if (pickRes.ok) {
                latestRef.current.log?.(
                  `Rider …${String(rider.id).slice(-4)} picked up your order 🛵`,
                  'rider'
                );
                setPhase('on-the-way');
                latestRef.current.onRefresh?.();
              } else if (pickRes.status !== 409) {
                logErrorOnce(
                  `pick-${pickRes.status}`,
                  `Pickup failed: ${pickRes.data?.error?.message || pickRes.status}`
                );
              }
            }
          }

          if (order.status === 'PICKED_UP') {
            setPhase('on-the-way');
            if (flags.moveT >= 0.985 && Date.now() - flags.deliverAttemptAt >= 1500) {
              flags.deliverAttemptAt = Date.now();
              const deliverRes = await call(`/api/orders/${orderId}/status`, {
                token: rider.token,
                method: 'POST',
                body: { status: 'DELIVERED' },
              });
              if (cancelled) return;
              if (deliverRes.ok) {
                flags.deliverLogged = true;
                latestRef.current.log?.('Order delivered — enjoy your meal! 🎉', 'success');
                latestRef.current.onRefresh?.();
                setPhase('completed');
                terminal = true;
              } else if (deliverRes.status !== 409) {
                logErrorOnce(
                  `deliver-${deliverRes.status}`,
                  `Delivery failed: ${deliverRes.data?.error?.message || deliverRes.status}`
                );
              }
            }
          }
        }
      } catch (err) {
        logErrorOnce('network', `Autopilot network hiccup: ${err?.message || 'offline'}`);
      } finally {
        busy = false;
        if (!cancelled && !terminal) {
          timer = setTimeout(tick, TICK_MS);
        }
      }
    };

    tick();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [enabled, orderId, customerToken, kitchen]);

  return { phase };
}
