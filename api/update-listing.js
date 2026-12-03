import { createClient } from '@supabase/supabase-js';
import { findForbiddenText } from '../lib/moderation.js';

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SECRET_KEY, {
  realtime: {
    params: {
      eventsPerSecond: 0,
    },
  },
});

// Cette fonction sert à modifier une annonce depuis « Mes annonces » :
//   GET  /api/update-listing?id=...  -> renvoie l'annonce (et ses horaires de retrait) pour remplir le formulaire
//   POST /api/update-listing         -> enregistre les modifications
//   POST /api/update-listing avec { action: 'delete', listingId } -> supprime l'annonce (ou, s'il y a une commande en cours, la RETIRE de la vente : elle est cachée aux acheteurs et gardée jusqu'à la fin de la commande)
//   POST /api/update-listing avec { action: 'delete_check', listingId } -> ce qu'il reste à honorer avant de supprimer (ne change rien)
//   (une récolte « Bientôt mûr » ne peut plus être supprimée ni modifiée dès qu'un acheteur l'a réservée)
//   POST /api/update-listing avec { action: 'open_sale', listingId } -> ouvre la vente d'une récolte « Bientôt mûr »
//   POST /api/update-listing avec { action: 'cancel_info' | 'cancel_harvest', listingId } -> annule une récolte « Bientôt mûr » (quand au moins un acheteur l'a réservée)
// Seul le vendeur qui a publié l'annonce peut la lire ici et la modifier.

const DAY_LABELS = ['', 'Lundi', 'Mardi', 'Mercredi', 'Jeudi', 'Vendredi', 'Samedi', 'Dimanche'];
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

const MAX_TITLE = 25;
const MAX_DESCRIPTION = 200;
const MAX_QUANTITY = 9999;
const MAX_PRICE = 10000;
const MAX_TIERS = 10;
const MAX_SHIPPING_PRICE = 500;
const DELIVERY_MODES = ['retrait', 'expedition', 'les_deux'];

// Annulation d'une récolte « Bientôt mûr » : 2 annulations tolérées sur 90 jours ; à la 3e, plus de « Bientôt mûr » pendant 30 jours
const CANCEL_WINDOW_DAYS = 90;
const CANCEL_TOLERATED = 2;
const CANCEL_BLOCK_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

// Combien de récoltes ce vendeur a annulées ces 90 derniers jours
async function countRecentCancellations(sellerId) {
  const since = new Date(Date.now() - CANCEL_WINDOW_DAYS * DAY_MS).toISOString();
  const { data, error } = await supabase
    .from('listings')
    .select('cancelled_at')
    .eq('seller_id', sellerId)
    .not('cancelled_at', 'is', null)
    .gte('cancelled_at', since);
  if (error) throw error;
  return (data || []).length;
}

// Une commande est « en cours » tant que l'argent de son retrait n'est ni versé ni remboursé
const OPEN_PAYOUT_STATUSES = ['en_attente', 'en_cours', 'probleme'];

// Cette annonce a-t-elle une commande en cours ? (on garde alors l'annonce, cachée, jusqu'à la fin de la commande)
async function hasOpenOrders(listingId) {
  const { data: items, error: itemsError } = await supabase
    .from('order_items')
    .select('order_id, seller_id, payout_id')
    .eq('listing_id', listingId);
  if (itemsError) throw itemsError;
  if (!items || items.length === 0) return false;

  // Les commandes récentes : chaque article est rattaché à son versement
  const payoutIds = [...new Set(items.map((it) => it.payout_id).filter(Boolean))];
  if (payoutIds.length > 0) {
    const { data: rows, error: rowsError } = await supabase
      .from('payouts')
      .select('id')
      .in('id', payoutIds)
      .in('status', OPEN_PAYOUT_STATUSES)
      .limit(1);
    if (rowsError) throw rowsError;
    if (rows && rows.length > 0) return true;
  }

  // Les anciennes commandes (article sans versement noté) : on regarde les versements du vendeur sur cette commande
  const legacy = items.filter((it) => !it.payout_id);
  if (legacy.length > 0) {
    const orderIds = [...new Set(legacy.map((it) => it.order_id).filter(Boolean))];
    const sellerIds = [...new Set(legacy.map((it) => it.seller_id).filter(Boolean))];
    if (orderIds.length > 0 && sellerIds.length > 0) {
      const { data: rows, error: rowsError } = await supabase
        .from('payouts')
        .select('id')
        .in('order_id', orderIds)
        .in('seller_id', sellerIds)
        .in('status', OPEN_PAYOUT_STATUSES)
        .limit(1);
      if (rowsError) throw rowsError;
      if (rows && rows.length > 0) return true;
    }
  }
  return false;
}

// Les commandes que le vendeur doit encore honorer pour cette annonce (retraits pas encore validés par le code, colis pas encore expédiés).
// Une ligne par créneau de retrait, plus une ligne « à expédier ». Jamais le nom d'un acheteur.
const INVARIABLE_UNITS = ['kg', 'g', 'mg', 'l', 'cl', 'ml', 'dl', 'm', 'cm', 'mm'];

function pluralWord(word) {
  if (INVARIABLE_UNITS.includes(word.toLowerCase())) return word;
  if (/[sxz]$/i.test(word)) return word;
  if (/al$/i.test(word)) return word.slice(0, -2) + 'aux';
  return word + 's';
}

function unitLabel(unit, count) {
  const u = String(unit == null ? '' : unit).trim() || 'kg';
  if (count <= 1) return u;
  const withDe = u.match(/^([^\s\d]+)(\s+(?:de |du |des |d').*)$/i);
  if (withDe) return pluralWord(withDe[1]) + withDe[2];
  if (/[\s\d]/.test(u)) return u;
  return pluralWord(u);
}

function parisParts(iso) {
  const parts = {};
  new Intl.DateTimeFormat('fr-FR', {
    timeZone: 'Europe/Paris', weekday: 'long', day: 'numeric', month: 'long', hour: 'numeric', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(iso)).forEach((p) => { parts[p.type] = p.value; });
  return parts;
}

function hourText(parts) {
  return parseInt(parts.hour, 10) + ' h' + (parts.minute === '00' ? '' : ' ' + parts.minute);
}

async function ordersToHonor(listingId, unit) {
  const { data: items, error: itemsError } = await supabase
    .from('order_items')
    .select('id, order_id, seller_id, payout_id, delivery_mode')
    .eq('listing_id', listingId);
  if (itemsError) throw itemsError;
  const withPayout = (items || []).filter((it) => it.payout_id);
  if (withPayout.length === 0) return { lines: [], orders: 0 };

  const payoutIds = [...new Set(withPayout.map((it) => it.payout_id))];
  const { data: payouts, error: payoutsError } = await supabase
    .from('payouts')
    .select('id, status, pickup_start_at, pickup_end_at, picked_up_at, shipped_at')
    .in('id', payoutIds)
    .in('status', OPEN_PAYOUT_STATUSES);
  if (payoutsError) throw payoutsError;
  const byId = {};
  (payouts || []).forEach((p) => { byId[p.id] = p; });

  const slots = {};
  let toShip = 0;
  const honored = new Set();
  withPayout.forEach((it) => {
    const p = byId[it.payout_id];
    if (!p) return;
    if (it.delivery_mode === 'expedition') {
      if (p.shipped_at) return;
      toShip += 1;
      honored.add(p.id);
      return;
    }
    if (p.picked_up_at) return;
    const key = p.pickup_start_at ? p.pickup_start_at + '|' + (p.pickup_end_at || '') : 'sans-creneau';
    if (!slots[key]) slots[key] = { start: p.pickup_start_at, end: p.pickup_end_at, count: 0 };
    slots[key].count += 1;
    honored.add(p.id);
  });

  const lines = Object.values(slots)
    .sort((a, b) => String(a.start || '').localeCompare(String(b.start || '')))
    .map((slot) => {
      const qty = slot.count + ' ' + unitLabel(unit, slot.count);
      if (!slot.start) return 'retrait : ' + qty;
      const a = parisParts(slot.start);
      const when = 'le ' + a.weekday + ' ' + a.day + ' ' + a.month;
      if (!slot.end) return when + ', à partir de ' + hourText(a) + ' : ' + qty;
      return when + ', de ' + hourText(a) + ' à ' + hourText(parisParts(slot.end)) + ' : ' + qty;
    });
  if (toShip > 0) lines.push('à expédier : ' + toShip + ' ' + unitLabel(unit, toShip));
  return { lines, orders: honored.size };
}

// Catégories que les particuliers peuvent vendre (produits frais, non transformés).
// Toutes les autres sont réservées aux vendeurs professionnels.
const PARTICULIER_CATEGORIES = ['Fruits', 'Légumes', 'Aromates', 'Fleurs du jardin'];

// Catégories ouvertes à tous (particuliers et professionnels), sans case de confirmation :
// les produits frais ci-dessus, plus les fruits à coque.
const OPEN_CATEGORIES = [...PARTICULIER_CATEGORIES, 'Fruits à coque'];

// Vérifie les horaires de retrait reçus du navigateur : on ne leur fait jamais confiance sur parole.
function validatePickupHours(input) {
  if (!Array.isArray(input) || input.length === 0) {
    return { error: 'Indiquez au moins un horaire de retrait pour enregistrer votre annonce.' };
  }
  if (input.length > 14) {
    return { error: 'Trop de plages horaires : deux au maximum par jour.' };
  }

  const byDay = {};
  for (const h of input) {
    if (!h || typeof h !== 'object') {
      return { error: 'Horaire de retrait invalide.' };
    }
    if (!Number.isInteger(h.day_of_week) || h.day_of_week < 1 || h.day_of_week > 7) {
      return { error: 'Jour de retrait invalide.' };
    }
    const day = DAY_LABELS[h.day_of_week];
    if (h.slot !== 1 && h.slot !== 2) {
      return { error: day + ' : plage horaire invalide.' };
    }
    if (typeof h.start_time !== 'string' || typeof h.end_time !== 'string' || !TIME_RE.test(h.start_time) || !TIME_RE.test(h.end_time)) {
      return { error: day + ' : heure invalide.' };
    }
    if (h.end_time <= h.start_time) {
      return { error: day + " : l'heure de fin doit être après l'heure de début." };
    }
    byDay[h.day_of_week] = byDay[h.day_of_week] || {};
    if (byDay[h.day_of_week][h.slot]) {
      return { error: day + ' : la même plage est indiquée deux fois.' };
    }
    byDay[h.day_of_week][h.slot] = h;
  }

  for (const dayNumber of Object.keys(byDay)) {
    const first = byDay[dayNumber][1];
    const second = byDay[dayNumber][2];
    if (second && !first) {
      return { error: DAY_LABELS[dayNumber] + ' : la 2e plage suppose une 1re plage.' };
    }
    if (first && second && second.start_time < first.end_time) {
      return { error: DAY_LABELS[dayNumber] + ' : la 2e plage doit commencer après la fin de la 1re.' };
    }
  }

  return {
    rows: input.map((h) => ({
      day_of_week: h.day_of_week,
      slot: h.slot,
      start_time: h.start_time,
      end_time: h.end_time,
    })),
  };
}

function validateShippingTiers(input) {
  if (!Array.isArray(input) || input.length === 0) {
    return { error: "Indiquez vos frais d'expédition : au moins un palier est obligatoire." };
  }
  if (input.length > MAX_TIERS) {
    return { error: "Trop de paliers de frais d'expédition : " + MAX_TIERS + ' au maximum.' };
  }

  const tiers = [];
  for (const t of input) {
    if (!t || typeof t !== 'object') {
      return { error: "Palier de frais d'expédition invalide." };
    }
    if (!Number.isInteger(t.min) || !Number.isInteger(t.max) || t.min < 1 || t.max < t.min || t.max > MAX_QUANTITY) {
      return { error: "Frais d'expédition : chaque palier doit aller d'une quantité de départ à une quantité de fin (nombres entiers, la fin n'est pas avant le début)." };
    }
    if (typeof t.price !== 'number' || !Number.isFinite(t.price) || t.price < 0 || t.price > MAX_SHIPPING_PRICE) {
      return { error: "Frais d'expédition : le montant d'un palier doit être compris entre 0 € et " + MAX_SHIPPING_PRICE + ' €.' };
    }
    if (Math.abs(Math.round(t.price * 100) - t.price * 100) > 1e-6) {
      return { error: "Frais d'expédition : un montant ne peut pas avoir plus de deux chiffres après la virgule." };
    }
    tiers.push({ min: t.min, max: t.max, price: Math.round(t.price * 100) / 100 });
  }

  tiers.sort((a, b) => a.min - b.min);

  for (let i = 1; i < tiers.length; i++) {
    if (tiers[i].min <= tiers[i - 1].max) {
      return { error: "Frais d'expédition : deux paliers ne peuvent pas se chevaucher (un palier commence après la fin du précédent)." };
    }
  }

  return { tiers };
}

// "18:00:00" -> "18:00" (la base renvoie parfois les secondes)
function cleanTime(value) {
  return String(value == null ? '' : value).slice(0, 5);
}

export default async function handler(req, res) {
  if (req.method !== 'GET' && req.method !== 'POST') {
    return res.status(405).json({ error: 'Méthode non autorisée' });
  }

  try {
    const authHeader = req.headers.authorization || '';
    const token = authHeader.replace('Bearer ', '');

    if (!token) {
      return res.status(401).json({ error: 'Vous devez être connecté pour modifier une annonce.' });
    }

    const { data: userData, error: userError } = await supabase.auth.getUser(token);

    if (userError || !userData.user) {
      return res.status(401).json({ error: 'Session invalide, reconnectez-vous.' });
    }

    const userId = userData.user.id;

    // Le vendeur lié à ce compte connecté
    const { data: seller, error: sellerError } = await supabase
      .from('sellers')
      .select('id, seller_type')
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
      .limit(1)
      .single();

    if (sellerError || !seller) {
      return res.status(400).json({ error: 'Aucun compte vendeur trouvé pour ce compte.' });
    }

    const listingId = req.method === 'GET' ? req.query.id : (req.body || {}).listingId;
    if (!listingId || typeof listingId !== 'string') {
      return res.status(400).json({ error: 'Annonce manquante.' });
    }

    // L'annonce doit exister et appartenir à ce vendeur
    const { data: existing, error: existingError } = await supabase
      .from('listings')
      .select('id, seller_id, title, description, price, unit, category, subcategory, harvest_date, harvest_at, image_url, quantity_available, pro_attested_at, is_bio, delivery_mode, shipping_tiers, availability_status, created_at, planned_date, withdrawn_at')
      .eq('id', listingId)
      .single();

    if (existingError || !existing) {
      return res.status(404).json({ error: 'Annonce introuvable.' });
    }
    if (existing.seller_id !== seller.id) {
      return res.status(403).json({ error: "Vous n'êtes pas autorisé à modifier cette annonce." });
    }

    // Annonce déjà retirée de la vente (commande en cours) : le vendeur ne la voit plus, rien ne peut s'y faire
    if (existing.withdrawn_at) {
      if ((req.body || {}).action === 'delete') {
        return res.status(200).json({ success: true, withdrawn: true });
      }
      return res.status(404).json({ error: 'Annonce introuvable.' });
    }

    // ---------- GET : les informations actuelles, pour remplir le formulaire ----------
    if (req.method === 'GET') {
      const { data: hoursRows, error: hoursReadError } = await supabase
        .from('listing_pickup_hours')
        .select('day_of_week, slot, start_time, end_time')
        .eq('listing_id', existing.id);

      if (hoursReadError) throw hoursReadError;

      const pickupHours = (hoursRows || []).map((h) => ({
        day_of_week: h.day_of_week,
        slot: h.slot,
        start_time: cleanTime(h.start_time),
        end_time: cleanTime(h.end_time),
      }));

      return res.status(200).json({
        sellerType: seller.seller_type,
        listing: existing,
        pickupHours,
      });
    }

    // ---------- Récolte « Bientôt mûr » : dès qu'un acheteur l'a réservée, plus de suppression ni de modification ----------
    // (sans réservation, le vendeur peut tout changer ou supprimer sans conséquence ; avec une réservation, il doit passer par « Annuler cette récolte »)
    const postAction = (req.body || {}).action;
    let activeReservations = 0;
    if (existing.availability_status === 'bientot_mur') {
      const { count, error: countError } = await supabase
        .from('listing_reservations')
        .select('id', { count: 'exact', head: true })
        .eq('listing_id', existing.id)
        .eq('status', 'active');
      if (countError) throw countError;
      activeReservations = count || 0;
    }
    if (existing.availability_status === 'bientot_mur' && activeReservations > 0 && postAction !== 'open_sale' && postAction !== 'cancel_info' && postAction !== 'cancel_harvest') {
      return res.status(400).json({
        error: (postAction === 'delete' || postAction === 'delete_check')
          ? "Des acheteurs ont déjà réservé cette récolte : vous ne pouvez plus la supprimer. Utilisez « Annuler cette récolte »."
          : "Des acheteurs ont déjà réservé cette récolte : vous ne pouvez plus la modifier. Utilisez « Annuler cette récolte » si vous ne pouvez pas la tenir.",
      });
    }

    // ---------- POST « cancel_info » : ce que l'annulation d'une récolte « Bientôt mûr » va entraîner pour le vendeur ----------
    if (postAction === 'cancel_info') {
      const before = await countRecentCancellations(seller.id);
      const after = before + 1;
      return res.status(200).json({
        cancellationsAfter: after,
        tolerated: CANCEL_TOLERATED,
        willBlock: after > CANCEL_TOLERATED,
        blockDays: CANCEL_BLOCK_DAYS,
        windowDays: CANCEL_WINDOW_DAYS,
      });
    }

    // ---------- POST « cancel_harvest » : annuler une récolte « Bientôt mûr » déjà réservée ----------
    if (postAction === 'cancel_harvest') {
      if (existing.availability_status !== 'bientot_mur') {
        return res.status(400).json({ error: "Cette récolte n'est plus à venir : elle est déjà en vente ou a été retirée." });
      }
      if (activeReservations === 0) {
        return res.status(400).json({ error: "Personne n'a encore réservé cette récolte : utilisez « Supprimer », sans aucune conséquence pour vous." });
      }

      // La condition sur le statut évite une double annulation si le vendeur clique deux fois
      const { data: cancelled, error: cancelError } = await supabase
        .from('listings')
        .update({ availability_status: 'annulee', cancelled_at: new Date().toISOString() })
        .eq('id', existing.id)
        .eq('seller_id', seller.id)
        .eq('availability_status', 'bientot_mur')
        .select('id')
        .maybeSingle();
      if (cancelError) throw cancelError;
      if (!cancelled) {
        return res.status(409).json({ error: "Cette récolte n'est plus à venir : elle est déjà en vente ou a été retirée." });
      }

      // Les réservations de cette récolte sont annulées (elles étaient gratuites : rien à rembourser)
      const { error: reservationsError } = await supabase
        .from('listing_reservations')
        .update({ status: 'annulee' })
        .eq('listing_id', existing.id)
        .eq('status', 'active');
      if (reservationsError) console.error('Erreur Supabase (annulation des réservations) :', reservationsError);

      const total = await countRecentCancellations(seller.id);
      return res.status(200).json({ success: true, cancellations: total, blocked: total > CANCEL_TOLERATED, blockDays: CANCEL_BLOCK_DAYS });
    }

    // ---------- POST « delete_check » : avant de supprimer, que reste-t-il à honorer ? (ne change rien) ----------
    if ((req.body || {}).action === 'delete_check') {
      const { data: unitRow } = await supabase.from('listings').select('unit').eq('id', existing.id).maybeSingle();
      const honor = await ordersToHonor(existing.id, unitRow ? unitRow.unit : null);
      return res.status(200).json({ lines: honor.lines, orders: honor.orders, title: existing.title });
    }

    // ---------- POST « delete » : supprimer l'annonce (remplace l'ancienne fonction delete-listing) ----------
    if ((req.body || {}).action === 'delete') {
      // Avec une commande en cours, l'annonce n'est PAS effacée : elle est retirée de la vente (cachée aux acheteurs)
      // et gardée jusqu'à la fin de la commande, pour que l'acheteur retrouve son produit et ses horaires.
      if (await hasOpenOrders(existing.id)) {
        const { error: withdrawError } = await supabase
          .from('listings')
          .update({ withdrawn_at: new Date().toISOString() })
          .eq('id', existing.id)
          .eq('seller_id', seller.id)
          .is('withdrawn_at', null);
        if (withdrawError) throw withdrawError;

        return res.status(200).json({ success: true, withdrawn: true });
      }

      const { error: deleteError } = await supabase
        .from('listings')
        .delete()
        .eq('id', existing.id)
        .eq('seller_id', seller.id);

      if (deleteError) throw deleteError;

      return res.status(200).json({ success: true });
    }

    // ---------- POST « open_sale » : ouvrir la vente d'une récolte « Bientôt mûr » ----------
    if ((req.body || {}).action === 'open_sale') {
      const { data: current, error: currentError } = await supabase
        .from('listings')
        .select('id, availability_status, planned_date')
        .eq('id', existing.id)
        .single();
      if (currentError || !current) {
        return res.status(404).json({ error: 'Annonce introuvable.' });
      }
      if (current.availability_status !== 'bientot_mur') {
        return res.status(400).json({ error: "Cette récolte n'est plus à venir : elle est déjà en vente ou a été retirée." });
      }

      const now = new Date();
      const todayParis = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris' }).format(now);

      // La vente ne s'ouvre pas avant la date de mise en vente prévue (la récolte n'est pas encore faite)
      const plannedIso = String(current.planned_date || '').slice(0, 10);
      if (plannedIso && todayParis < plannedIso) {
        const [py, pm, pd] = plannedIso.split('-');
        return res.status(400).json({ error: 'Cette récolte est prévue le ' + pd + '/' + pm + '/' + py + '. Vous pourrez la mettre en vente à partir de ce jour-là.' });
      }

      // La condition sur le statut évite une double ouverture si le vendeur clique deux fois
      const { data: opened, error: openError } = await supabase
        .from('listings')
        .update({
          availability_status: 'disponible',
          harvest_at: now.toISOString(),
          harvest_date: todayParis,
          sale_opened_at: now.toISOString(),
        })
        .eq('id', existing.id)
        .eq('seller_id', seller.id)
        .eq('availability_status', 'bientot_mur')
        .select('id')
        .maybeSingle();

      if (openError) throw openError;
      if (!opened) {
        return res.status(409).json({ error: "Cette récolte n'est plus à venir : elle est déjà en vente ou a été retirée." });
      }

      return res.status(200).json({ success: true, listingId: existing.id });
    }

    // ---------- POST : enregistrer les modifications ----------
    const { title, description, price, unit, category, subcategory, harvestDate, harvestAt, imageUrl, pickupHours, quantity, proAttest, isBio, deliveryMode, shippingTiers, plannedDate } = req.body;
    const isPro = seller.seller_type === 'professionnel';

    // Titre et description : mêmes limites que sur la page « Publier une annonce »
    const cleanTitle = typeof title === 'string' ? title.trim() : '';
    if (!cleanTitle) {
      return res.status(400).json({ error: "Indiquez le titre de l'annonce." });
    }
    if (cleanTitle.length > MAX_TITLE) {
      return res.status(400).json({ error: 'Le titre est trop long (' + MAX_TITLE + ' lettres au maximum).' });
    }
    const cleanDescription = typeof description === 'string' ? description : '';
    if (cleanDescription.length > MAX_DESCRIPTION) {
      return res.status(400).json({ error: 'La description est trop longue (' + MAX_DESCRIPTION + ' caractères au maximum).' });
    }

    // Le titre et la description sont publics : ni insulte ni propos discriminatoire (racisme, sexisme, homophobie…)
    for (const [field, text] of [['le titre', cleanTitle], ['la description', cleanDescription]]) {
      const forbidden = findForbiddenText(text);
      if (forbidden) {
        console.warn('Modification refusée (' + forbidden + ') : vendeur ' + seller.id + ', ' + field);
        return res.status(400).json({
          error: 'Votre annonce n\'a pas été publiée : ' + field + ' contient des propos injurieux ou discriminatoires. Modifiez-' + (field === 'le titre' ? 'le' : 'la') + ' puis réessayez.',
        });
      }
    }

    // Prix et unité
    if (typeof price !== 'number' || !Number.isFinite(price) || price <= 0 || price > MAX_PRICE) {
      return res.status(400).json({ error: 'Indiquez un prix valide, supérieur à 0 €.' });
    }
    if (Math.abs(Math.round(price * 100) - price * 100) > 1e-6) {
      return res.status(400).json({ error: 'Le prix ne peut pas avoir plus de deux chiffres après la virgule.' });
    }
    const cleanUnit = typeof unit === 'string' ? unit.trim() : '';
    if (!cleanUnit || cleanUnit.length > 60) {
      return res.status(400).json({ error: "Indiquez l'unité de vente (60 caractères au maximum)." });
    }

    // Catégorie : mêmes règles qu'à la publication
    if (typeof category !== 'string' || !category) {
      return res.status(400).json({ error: 'Choisissez une catégorie.' });
    }
    if (!isPro && !OPEN_CATEGORIES.includes(category)) {
      return res.status(403).json({
        error: 'Cette catégorie est réservée aux vendeurs professionnels. En tant que particulier, vous pouvez vendre des fruits, des légumes, des aromates, des fleurs du jardin et des fruits à coque.',
      });
    }
    const cleanSubcategory = typeof subcategory === 'string' && subcategory ? subcategory : null;

    // Un professionnel qui vend une catégorie réservée aux professionnels doit avoir confirmé son activité
    const proOnlyCategory = isPro && !PARTICULIER_CATEGORIES.includes(category);
    const needsAttest = isPro && !OPEN_CATEGORIES.includes(category);
    let proAttestedAt = null;
    if (needsAttest) {
      if (existing.pro_attested_at) {
        proAttestedAt = existing.pro_attested_at;
      } else if (proAttest === true) {
        proAttestedAt = new Date().toISOString();
      } else {
        return res.status(400).json({
          error: "Pour enregistrer cette annonce, cochez la case de confirmation : vous avez déclaré votre activité aux autorités compétentes et vous respectez l'étiquetage obligatoire de vos produits.",
        });
      }
    }

    // « Bio » : réservé aux professionnels
    let bio = false;
    if (isBio === true) {
      if (!isPro) {
        return res.status(400).json({ error: 'La mention « Bio » est réservée aux professionnels.' });
      }
      bio = true;
    }

    // Date et heure de récolte
    let harvestMoment = null;
    if (harvestAt != null && harvestAt !== '') {
      const parsed = new Date(harvestAt);
      if (Number.isNaN(parsed.getTime())) {
        return res.status(400).json({ error: "La date et l'heure de récolte ne sont pas valides." });
      }
      if (parsed.getTime() > Date.now() + 5 * 60 * 1000) {
        return res.status(400).json({ error: 'La récolte ne peut pas être dans le futur.' });
      }
      harvestMoment = parsed.toISOString();
    }

    // Mode de remise : l'expédition est réservée aux professionnels, pour une catégorie réservée aux professionnels
    // ou pour des aromates (sauf une récolte « Bientôt mûr », qui se retire toujours chez le vendeur)
    const mode = deliveryMode == null ? 'retrait' : deliveryMode;
    if (!DELIVERY_MODES.includes(mode)) {
      return res.status(400).json({ error: 'Mode de remise invalide : choisissez retrait, expédition ou les deux.' });
    }
    const aromatesShippable = category === 'Aromates' && existing.availability_status !== 'bientot_mur';
    if (mode !== 'retrait' && !(isPro && (proOnlyCategory || aromatesShippable))) {
      return res.status(403).json({ error: "L'expédition n'est pas possible pour cette catégorie de produits : seul le retrait est proposé." });
    }

    // Quantité disponible
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY) {
      return res.status(400).json({ error: 'Indiquez la quantité disponible : un nombre entier entre 1 et ' + MAX_QUANTITY + '.' });
    }

    // Horaires de retrait (obligatoires si le retrait est proposé) et frais d'expédition (obligatoires si l'expédition est proposée)
    let hours = { rows: [] };
    if (mode !== 'expedition') {
      hours = validatePickupHours(pickupHours);
      if (hours.error) {
        return res.status(400).json({ error: hours.error });
      }
    }
    let shipping = { tiers: null };
    if (mode !== 'retrait') {
      shipping = validateShippingTiers(shippingTiers);
      if (shipping.error) {
        return res.status(400).json({ error: shipping.error });
      }
    }

    // Récolte « Bientôt mûr » (pas encore réservée) : la date de mise en vente prévue se modifie ici,
    // et il n'y a pas de date de récolte puisque la récolte n'est pas encore faite
    const isComing = existing.availability_status === 'bientot_mur';
    let plannedIso = null;
    if (isComing) {
      if (!PARTICULIER_CATEGORIES.includes(category)) {
        return res.status(400).json({ error: 'Une récolte « Bientôt mûr » doit être un fruit, un légume, un aromate ou une fleur du jardin.' });
      }
      const todayParis = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris' }).format(new Date());
      const latestDate = new Date(todayParis + 'T00:00:00Z');
      latestDate.setUTCDate(latestDate.getUTCDate() + 3);
      const latestParis = latestDate.toISOString().slice(0, 10);
      plannedIso = typeof plannedDate === 'string' ? plannedDate.slice(0, 10) : '';
      if (!/^\d{4}-\d{2}-\d{2}$/.test(plannedIso)) {
        return res.status(400).json({ error: 'Indiquez la date de mise en vente prévue.' });
      }
      if (plannedIso < todayParis || plannedIso > latestParis) {
        const fr = (iso) => iso.split('-').reverse().join('/');
        return res.status(400).json({ error: 'La date de mise en vente prévue doit être comprise entre le ' + fr(todayParis) + ' et le ' + fr(latestParis) + ' (3 jours au maximum).' });
      }
    }

    // Ce qui change dans l'annonce
    const changes = {
      title: cleanTitle,
      description: cleanDescription,
      price,
      unit: cleanUnit,
      category,
      subcategory: cleanSubcategory,
      harvest_date: harvestDate || (harvestMoment ? harvestMoment.slice(0, 10) : null),
      harvest_at: harvestMoment,
      quantity_available: quantity,
      pro_attested_at: proAttestedAt,
      is_bio: bio,
      delivery_mode: mode,
      shipping_tiers: shipping.tiers,
      multi_parcel: mode !== 'retrait',
    };

    if (isComing) {
      changes.planned_date = plannedIso;
      changes.harvest_date = null;
      changes.harvest_at = null;
    }

    // Une nouvelle photo n'est enregistrée que si le vendeur en a choisi une ; sinon l'ancienne reste
    if (typeof imageUrl === 'string' && imageUrl) {
      changes.image_url = imageUrl;
    }

    // Si le prix ou l'unité change, la promotion en cours n'a plus de sens : elle est retirée
    if (Number(existing.price) !== price || (existing.unit || '') !== cleanUnit) {
      changes.promo_percent = null;
      changes.promo_price = null;
      changes.promo_starts_at = null;
      changes.promo_ends_at = null;
      changes.promo_clearance = false;
      changes.lot_quantity = null;
      changes.lot_price = null;
    }

    // Les anciens horaires sont gardés de côté, pour les remettre si l'enregistrement des nouveaux échoue
    const { data: oldHours, error: oldHoursError } = await supabase
      .from('listing_pickup_hours')
      .select('day_of_week, slot, start_time, end_time')
      .eq('listing_id', existing.id);
    if (oldHoursError) throw oldHoursError;

    const { data: updated, error: updateError } = await supabase
      .from('listings')
      .update(changes)
      .eq('id', existing.id)
      .eq('seller_id', seller.id)
      .select()
      .single();

    if (updateError) throw updateError;

    // Remplacer les horaires de retrait
    const { error: deleteHoursError } = await supabase
      .from('listing_pickup_hours')
      .delete()
      .eq('listing_id', existing.id);

    let hoursError = deleteHoursError;
    if (!hoursError && hours.rows.length > 0) {
      ({ error: hoursError } = await supabase
        .from('listing_pickup_hours')
        .insert(hours.rows.map((h) => ({ ...h, listing_id: existing.id }))));
    }

    if (hoursError) {
      console.error('Erreur Supabase (horaires de retrait) :', hoursError);

      // On remet les anciens horaires : il ne doit jamais y avoir une annonce avec retrait sans horaires
      await supabase.from('listing_pickup_hours').delete().eq('listing_id', existing.id);
      if (oldHours && oldHours.length > 0) {
        const { error: restoreError } = await supabase
          .from('listing_pickup_hours')
          .insert(oldHours.map((h) => ({ ...h, listing_id: existing.id })));
        if (restoreError) console.error('Impossible de remettre les anciens horaires :', restoreError);
      }

      return res.status(500).json({
        error: "Vos modifications n'ont pas pu être enregistrées avec les horaires de retrait. Réessayez dans quelques instants.",
      });
    }

    res.status(200).json({ listing: updated, pickupHours: hours.rows });

  } catch (error) {
    console.error(error);
    res.status(500).json({ error: error.message });
  }
}

