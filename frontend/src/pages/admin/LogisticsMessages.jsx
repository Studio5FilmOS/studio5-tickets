import React, { useState, useEffect, useCallback } from 'react';
import {
  MessageSquare, Send, Save, RefreshCw, Users, CheckCircle2,
  Clock, DollarSign, ShieldCheck, AlertCircle, Sparkles
} from 'lucide-react';
import Swal from 'sweetalert2';
import api from '../../services/api';

const sanitizePreviewText = (raw) => String(raw || '').replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();

const renderMetaPreview = (templateName, senderBrand, rawMessage, campaignName) => {
  const clean = sanitizePreviewText(rawMessage).slice(0, 950) || '[Tu mensaje aparecerá aquí]';
  if (templateName === 'comunicado_externo_studio5') {
    const brand = String(senderBrand || campaignName || 'Studio 5').trim();
    return `Hola [Nombre], te saludamos cordialmente de ${brand} para compartirte lo siguiente: ${clean} ¡Muchas gracias!`;
  }
  return `Hola [Nombre], te habla KAI de Studio 5. ${clean} ¡Un abrazo de parte del equipo!`;
};

const GroupMessageCard = ({
  groupKey,
  title,
  subtitle,
  accentColor,
  icon: Icon,
  totalContacts,
  totalWhatsapp,
  newWhatsapp,
  message,
  onChangeMessage,
  skipAlreadySent,
  onToggleSkip,
  templateName,
  senderBrand,
  campaignName,
  maxBatch = 220,
  unitCostUsd,
  saving,
  sending,
  onSaveDraft,
  onApproveAndSend
}) => {
  const cleanLen = sanitizePreviewText(message).length;
  const eligibleCount = skipAlreadySent ? newWhatsapp : totalWhatsapp;
  const targetCount = Math.min(eligibleCount, Math.max(1, parseInt(maxBatch, 10) || 220));
  const estimatedBatchUsd = (targetCount * unitCostUsd).toFixed(2);
  const previewText = renderMetaPreview(templateName, senderBrand, message, campaignName);

  return (
    <div
      className="glass-panel"
      style={{
        padding: '20px',
        borderRadius: '18px',
        border: `1px solid ${accentColor}44`,
        display: 'flex',
        flexDirection: 'column',
        gap: '14px'
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '10px', flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
          <div
            style={{
              width: '38px',
              height: '38px',
              borderRadius: '10px',
              background: `${accentColor}1f`,
              border: `1px solid ${accentColor}55`,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: accentColor,
              flexShrink: 0
            }}
          >
            <Icon size={20} />
          </div>
          <div>
            <h3 style={{ margin: 0, fontSize: '1.05rem', fontWeight: 800, color: '#fff' }}>{title}</h3>
            <p style={{ margin: '2px 0 0 0', fontSize: '0.76rem', color: 'var(--text-muted)' }}>{subtitle}</p>
          </div>
        </div>

        <div
          style={{
            padding: '6px 10px',
            borderRadius: '10px',
            background: `${accentColor}16`,
            border: `1px solid ${accentColor}40`,
            fontSize: '0.75rem',
            color: accentColor,
            fontWeight: 700,
            textAlign: 'right'
          }}
        >
          <div>{totalWhatsapp} con WhatsApp / {totalContacts} totales</div>
          <div style={{ fontSize: '0.7rem', opacity: 0.9 }}>
            {newWhatsapp} sin este envío aún
          </div>
        </div>
      </div>

      <div>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
          <label style={{ fontSize: '0.78rem', fontWeight: 700, color: '#e2e8f0', margin: 0 }}>
            Mensaje para {groupKey === 'DISPATCHED' ? 'Pendientes' : 'Entregados'}
          </label>
          <span style={{ fontSize: '0.72rem', color: cleanLen > 900 ? '#f59e0b' : 'var(--text-muted)' }}>
            {cleanLen} / 950 caracteres
          </span>
        </div>
        <textarea
          rows={5}
          maxLength={950}
          value={message}
          onChange={(e) => onChangeMessage(e.target.value)}
          placeholder={
            groupKey === 'DISPATCHED'
              ? 'Escribe aquí el recordatorio para quienes aún tienen su entrega pendiente...'
              : 'Escribe aquí el agradecimiento para quienes ya completaron su entrega...'
          }
          style={{
            width: '100%',
            padding: '12px',
            borderRadius: '12px',
            background: 'rgba(0,0,0,0.38)',
            border: '1px solid rgba(255,255,255,0.12)',
            color: '#fff',
            fontSize: '0.86rem',
            lineHeight: 1.5,
            resize: 'vertical',
            boxSizing: 'border-box'
          }}
        />
      </div>

      {/* Vista previa exacta de cómo sale aprobado por Meta */}
      <div
        style={{
          padding: '12px 14px',
          borderRadius: '12px',
          background: 'rgba(16, 185, 129, 0.06)',
          border: '1px solid rgba(16, 185, 129, 0.25)'
        }}
      >
        <div style={{ fontSize: '0.7rem', fontWeight: 800, color: '#34d399', textTransform: 'uppercase', letterSpacing: '0.04em', marginBottom: '5px', display: 'flex', alignItems: 'center', gap: '6px' }}>
          <ShieldCheck size={13} /> Vista Previa Plantilla Oficial Meta ({templateName})
        </div>
        <p style={{ margin: 0, fontSize: '0.8rem', color: '#e2e8f0', lineHeight: 1.5 }}>
          {previewText}
        </p>
      </div>

      {/* Evitar duplicados + costo estimado del lote */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
        <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', fontSize: '0.79rem', color: '#cbd5e1', margin: 0 }}>
          <input
            type="checkbox"
            checked={skipAlreadySent}
            onChange={(e) => onToggleSkip(e.target.checked)}
            style={{ width: '16px', height: '16px', accentColor: 'var(--accent)', cursor: 'pointer' }}
          />
          <span>
            Enviar solo a quienes aún no recibieron este mensaje (<strong>{newWhatsapp}</strong> nuevos vs {totalWhatsapp} totales)
          </span>
        </label>

        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            padding: '8px 12px',
            borderRadius: '10px',
            background: 'rgba(255,255,255,0.03)',
            border: '1px solid rgba(255,255,255,0.08)',
            fontSize: '0.78rem'
          }}
        >
          <span style={{ color: 'var(--text-muted)' }}>
            Costo estimado Meta WhatsApp ({targetCount}{eligibleCount > targetCount ? ` de ${eligibleCount}` : ''} envíos):
          </span>
          <strong style={{ color: 'var(--accent)' }}>${estimatedBatchUsd} USD</strong>
        </div>
      </div>

      <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', marginTop: 'auto' }}>
        <button
          type="button"
          onClick={onSaveDraft}
          disabled={saving || sending}
          className="btn-secondary"
          style={{
            flex: '1 1 130px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            gap: '6px',
            padding: '10px 14px',
            borderRadius: '10px',
            fontSize: '0.82rem',
            fontWeight: 700
          }}
        >
          <Save size={15} /> {saving ? 'Guardando...' : 'Guardar Borrador'}
        </button>

        <button
          type="button"
          onClick={onApproveAndSend}
          disabled={sending || targetCount <= 0 || !cleanLen}
          className="btn-primary"
          style={{
            flex: '1 1 190px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            gap: '6px',
            padding: '10px 16px',
            borderRadius: '10px',
            fontSize: '0.82rem',
            fontWeight: 800,
            background: targetCount > 0 && cleanLen ? accentColor : undefined,
            color: targetCount > 0 && cleanLen ? '#0b0c10' : undefined
          }}
        >
          <Send size={15} /> {sending ? 'Enviando con KAI...' : `Aprobar y Enviar (${targetCount})`}
        </button>
      </div>
    </div>
  );
};

const LogisticsMessages = () => {
  const [campaigns, setCampaigns] = useState([]);
  const [selectedCampaignId, setSelectedCampaignId] = useState('');
  const [loadingCampaigns, setLoadingCampaigns] = useState(true);
  const [loadingDetail, setLoadingDetail] = useState(false);

  const [templateName, setTemplateName] = useState('mensaje_directo_studio5');
  const [senderBrand, setSenderBrand] = useState('');
  const [pendingMessage, setPendingMessage] = useState('');
  const [deliveredMessage, setDeliveredMessage] = useState('');
  const [skipPendingSent, setSkipPendingSent] = useState(true);
  const [skipDeliveredSent, setSkipDeliveredSent] = useState(true);
  const [maxBatch, setMaxBatch] = useState(220);

  const [counts, setCounts] = useState({
    pending_total: 0,
    pending_whatsapp: 0,
    pending_new_whatsapp: 0,
    delivered_total: 0,
    delivered_whatsapp: 0,
    delivered_new_whatsapp: 0
  });
  const [spentSummary, setSpentSummary] = useState({
    campaign_sent_messages: 0,
    campaign_spent_usd: 0,
    organizer_sent_messages: 0,
    organizer_spent_usd: 0,
    unit_cost_usd: 0.074
  });
  const [logs, setLogs] = useState([]);

  const [savingDraft, setSavingDraft] = useState(false);
  const [sendingGroup, setSendingGroup] = useState('');

  const fetchCampaigns = useCallback(async () => {
    setLoadingCampaigns(true);
    try {
      const res = await api.get('/logistics/campaigns');
      const list = Array.isArray(res.data?.data) ? res.data.data : [];
      setCampaigns(list);
      if (list.length > 0 && !selectedCampaignId) {
        setSelectedCampaignId(list[0].id);
      }
    } catch (err) {
      Swal.fire('Error', err?.response?.data?.message || 'No se pudieron cargar las campañas.', 'error');
    } finally {
      setLoadingCampaigns(false);
    }
  }, [selectedCampaignId]);

  const fetchMessagingDetail = useCallback(async (campId) => {
    if (!campId) return;
    setLoadingDetail(true);
    try {
      const res = await api.get(`/logistics/campaigns/${campId}/messaging`);
      if (res.data?.status === 'OK' && res.data.data) {
        const d = res.data.data;
        setTemplateName(d.config?.template_name || 'mensaje_directo_studio5');
        setSenderBrand(d.config?.sender_brand || '');
        setPendingMessage(d.config?.pending_message || '');
        setDeliveredMessage(d.config?.delivered_message || '');
        setCounts(d.counts || {});
        setSpentSummary(d.spent_summary || { unit_cost_usd: d.unit_cost_usd || 0.074 });
        setLogs(Array.isArray(d.logs) ? d.logs : []);
      }
    } catch (err) {
      Swal.fire('Error', err?.response?.data?.message || 'No se pudieron cargar los datos de mensajería.', 'error');
    } finally {
      setLoadingDetail(false);
    }
  }, []);

  useEffect(() => {
    fetchCampaigns();
  }, [fetchCampaigns]);

  useEffect(() => {
    if (selectedCampaignId) {
      fetchMessagingDetail(selectedCampaignId);
    }
  }, [selectedCampaignId, fetchMessagingDetail]);

  const processingLog = logs.find(l => l.details?.status === 'processing') || null;
  useEffect(() => {
    if (!processingLog || !selectedCampaignId) return;
    const timer = setInterval(() => {
      fetchMessagingDetail(selectedCampaignId);
    }, 4000);
    return () => clearInterval(timer);
  }, [processingLog, selectedCampaignId, fetchMessagingDetail]);

  const selectedCampaign = campaigns.find(c => c.id === selectedCampaignId) || null;
  const unitCost = Number(spentSummary?.unit_cost_usd || 0.074);

  const handleSaveDrafts = async () => {
    if (!selectedCampaignId) return;
    setSavingDraft(true);
    try {
      const res = await api.put(`/logistics/campaigns/${selectedCampaignId}/messaging`, {
        template_name: templateName,
        sender_brand: senderBrand,
        pending_message: pendingMessage,
        delivered_message: deliveredMessage
      });
      if (res.data?.status === 'OK') {
        Swal.fire({
          icon: 'success',
          title: 'Borradores guardados',
          text: 'Los mensajes personalizados de esta campaña quedaron guardados.',
          timer: 1600,
          showConfirmButton: false,
          background: '#16171f',
          color: '#fff'
        });
      }
    } catch (err) {
      Swal.fire('Error', err?.response?.data?.message || 'No se pudieron guardar los borradores.', 'error');
    } finally {
      setSavingDraft(false);
    }
  };

  const handleApproveAndSend = async (groupKey) => {
    if (!selectedCampaign) return;
    const isPending = groupKey === 'DISPATCHED';
    const rawMsg = isPending ? pendingMessage : deliveredMessage;
    const skipFlag = isPending ? skipPendingSent : skipDeliveredSent;
    const eligibleCount = isPending
      ? (skipFlag ? counts.pending_new_whatsapp : counts.pending_whatsapp)
      : (skipFlag ? counts.delivered_new_whatsapp : counts.delivered_whatsapp);
    const batchLimit = Math.min(1500, Math.max(1, parseInt(maxBatch, 10) || 220));
    const targetCount = Math.min(eligibleCount, batchLimit);

    if (!sanitizePreviewText(rawMsg)) {
      Swal.fire('Mensaje vacío', 'Redacta primero el mensaje antes de aprobar el envío.', 'warning');
      return;
    }
    if (targetCount <= 0) {
      Swal.fire('Sin destinatarios', 'No hay números de WhatsApp nuevos para enviar en este grupo.', 'info');
      return;
    }

    const estUsd = (targetCount * unitCost).toFixed(2);
    const fullPreview = renderMetaPreview(templateName, senderBrand, rawMsg, selectedCampaign.name);

    const confirm = await Swal.fire({
      title: isPending ? '¿Aprobar envío a Pendientes?' : '¿Aprobar envío a Entregados?',
      html: `
        <div style="text-align:left; font-size:0.86rem; line-height:1.5; color:#cbd5e1;">
          <p style="margin:0 0 8px 0;"><strong>Campaña:</strong> ${selectedCampaign.name}</p>
          <p style="margin:0 0 8px 0;"><strong>Destinatarios por WhatsApp en esta tanda:</strong> ${targetCount}${eligibleCount > targetCount ? ` (de ${eligibleCount} elegibles)` : ''} personas</p>
          <p style="margin:0 0 10px 0;"><strong>Costo estimado Meta API:</strong> <span style="color:#DEB841; font-weight:800;">$${estUsd} USD</span> ($${unitCost.toFixed(3)} c/u)</p>
          <div style="background:rgba(0,0,0,0.35); border:1px solid rgba(255,255,255,0.12); border-radius:10px; padding:10px; font-size:0.8rem; color:#fff;">
            ${fullPreview.replace(/</g, '&lt;').replace(/>/g, '&gt;')}
          </div>
        </div>
      `,
      icon: 'question',
      showCancelButton: true,
      confirmButtonText: `Sí, iniciar envío a ${targetCount}`,
      cancelButtonText: 'Cancelar',
      confirmButtonColor: isPending ? '#f59e0b' : '#10b981',
      cancelButtonColor: '#334155',
      background: '#16171f',
      color: '#fff',
      width: '500px'
    });

    if (!confirm.isConfirmed) return;

    setSendingGroup(groupKey);
    try {
      const res = await api.post(`/logistics/campaigns/${selectedCampaign.id}/messaging/send`, {
        target_group: groupKey,
        message: rawMsg,
        template_name: templateName,
        sender_brand: senderBrand,
        skip_already_sent: skipFlag,
        max_batch: batchLimit
      });

      if (res.data?.status === 'OK') {
        await fetchMessagingDetail(selectedCampaign.id);
        Swal.fire({
          icon: 'success',
          title: '¡Envío Iniciado en Segundo Plano!',
          html: `
            <div style="font-size:0.86rem; color:#cbd5e1; line-height:1.6;">
              <p style="margin:0 0 6px 0;">KAI está despachando por lotes seguros a <strong>${res.data?.data?.total_targeted || targetCount}</strong> destinatarios sin saturar Meta.</p>
              <p style="margin:0;">Puedes ver el avance en tiempo real justo arriba en esta misma pantalla.</p>
            </div>
          `,
          confirmButtonColor: '#DEB841',
          background: '#16171f',
          color: '#fff'
        });
      }
    } catch (err) {
      Swal.fire('Error en el envío', err?.response?.data?.message || 'No se pudo iniciar el envío.', 'error');
    } finally {
      setSendingGroup('');
    }
  };

  return (
    <div className="fade-in" style={{ maxWidth: '1120px', margin: '0 auto', padding: '24px 16px' }}>
      {/* Header con bloque de transparencia de costo Meta en la esquina superior derecha */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '16px', marginBottom: '22px', flexWrap: 'wrap' }}>
        <div>
          <p style={{ fontSize: '0.75rem', color: 'var(--accent)', fontWeight: 800, textTransform: 'uppercase', letterSpacing: '2px', marginBottom: '4px' }}>
            Logística · Difusión WhatsApp
          </p>
          <h1 style={{ fontSize: '1.85rem', fontWeight: 900, color: '#fff', margin: 0, display: 'flex', alignItems: 'center', gap: '10px' }}>
            <MessageSquare size={26} color="var(--accent)" /> Centro de Mensajes KAI
          </h1>
          <p style={{ color: 'var(--text-muted)', fontSize: '0.85rem', marginTop: '4px', marginBottom: 0 }}>
            Selecciona una campaña, redacta el mensaje para pendientes y entregados, y aprueba el envío masivo por separado.
          </p>
        </div>

        {/* Esquina de Costo Real Meta API (solo informativo / respaldo de consumo, sin módulo de cobro aún) */}
        <div
          className="glass-panel"
          style={{
            padding: '12px 16px',
            borderRadius: '14px',
            border: '1px solid rgba(222,184,65,0.35)',
            background: 'rgba(222,184,65,0.06)',
            minWidth: '250px'
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', marginBottom: '4px' }}>
            <span style={{ fontSize: '0.7rem', fontWeight: 800, color: 'var(--accent)', textTransform: 'uppercase', letterSpacing: '0.05em', display: 'flex', alignItems: 'center', gap: '5px' }}>
              <DollarSign size={13} /> Consumo WhatsApp Meta
            </span>
            <span style={{ fontSize: '0.68rem', color: '#94a3b8', background: 'rgba(255,255,255,0.06)', padding: '2px 7px', borderRadius: '999px' }}>
              ${unitCost.toFixed(3)} USD / msg
            </span>
          </div>
          <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: '12px' }}>
            <span style={{ fontSize: '1.35rem', fontWeight: 900, color: '#fff' }}>
              ${Number(spentSummary?.campaign_spent_usd || 0).toFixed(2)} <span style={{ fontSize: '0.75rem', fontWeight: 700, color: 'var(--accent)' }}>USD</span>
            </span>
            <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>
              {spentSummary?.campaign_sent_messages || 0} enviados en campaña
            </span>
          </div>
          {Number(spentSummary?.organizer_sent_messages || 0) > Number(spentSummary?.campaign_sent_messages || 0) && (
            <div style={{ fontSize: '0.7rem', color: '#cbd5e1', marginTop: '4px' }}>
              Total acumulado organizador: <strong>${Number(spentSummary.organizer_spent_usd || 0).toFixed(2)} USD</strong> ({spentSummary.organizer_sent_messages} msgs)
            </div>
          )}
          <div style={{ fontSize: '0.68rem', color: '#94a3b8', marginTop: '4px' }}>
            Registro de costo real de plataforma Meta (respaldo sin cobro activo).
          </div>
        </div>
      </div>

      {/* Selector de campaña y plantilla */}
      <div
        className="glass-panel"
        style={{
          padding: '16px 18px',
          borderRadius: '16px',
          marginBottom: '20px',
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))',
          gap: '14px',
          alignItems: 'end'
        }}
      >
        <div>
          <label style={{ fontSize: '0.74rem', fontWeight: 700, color: 'var(--text-muted)', display: 'block', marginBottom: '6px' }}>
            Campaña de Logística
          </label>
          <div style={{ display: 'flex', gap: '8px' }}>
            <select
              value={selectedCampaignId}
              onChange={(e) => setSelectedCampaignId(e.target.value)}
              disabled={loadingCampaigns}
              style={{
                flex: 1,
                padding: '10px 12px',
                borderRadius: '10px',
                background: '#111218',
                border: '1px solid rgba(255,255,255,0.14)',
                color: '#fff',
                fontSize: '0.88rem',
                fontWeight: 700,
                marginBottom: 0
              }}
            >
              {campaigns.map(c => (
                <option key={c.id} value={c.id}>
                  {c.name} ({c.dispatched_count || 0} pend. / {c.received_count || 0} entreg.)
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={() => selectedCampaignId && fetchMessagingDetail(selectedCampaignId)}
              className="btn-secondary"
              title="Actualizar conteos en vivo"
              style={{ padding: '10px 12px', borderRadius: '10px', width: 'auto' }}
            >
              <RefreshCw size={16} className={loadingDetail ? 'spinner' : ''} />
            </button>
          </div>
        </div>

        <div>
          <label style={{ fontSize: '0.74rem', fontWeight: 700, color: 'var(--text-muted)', display: 'block', marginBottom: '6px' }}>
            Formato de Saludo (Plantilla Meta Aprobada)
          </label>
          <select
            value={templateName}
            onChange={(e) => setTemplateName(e.target.value)}
            style={{
              width: '100%',
              padding: '10px 12px',
              borderRadius: '10px',
              background: '#111218',
              border: '1px solid rgba(255,255,255,0.14)',
              color: '#fff',
              fontSize: '0.85rem',
              fontWeight: 600,
              marginBottom: 0
            }}
          >
            <option value="mensaje_directo_studio5">KAI de Studio 5 ("Hola [Nombre], te habla KAI de Studio 5...")</option>
            <option value="comunicado_externo_studio5">Comunicado Marca Propia ("Hola [Nombre], te saludamos de [Entidad]...")</option>
          </select>
        </div>

        {templateName === 'comunicado_externo_studio5' && (
          <div>
            <label style={{ fontSize: '0.74rem', fontWeight: 700, color: 'var(--text-muted)', display: 'block', marginBottom: '6px' }}>
              Nombre de la Campaña / Entidad que saluda
            </label>
            <input
              type="text"
              value={senderBrand}
              onChange={(e) => setSenderBrand(e.target.value)}
              placeholder={selectedCampaign?.name || 'Ej. la campaña de canastas navideñas'}
              style={{
                width: '100%',
                padding: '10px 12px',
                borderRadius: '10px',
                background: '#111218',
                border: '1px solid rgba(255,255,255,0.14)',
                color: '#fff',
                fontSize: '0.85rem',
                marginBottom: 0
              }}
            />
          </div>
        )}
        <div>
          <label style={{ fontSize: '0.74rem', fontWeight: 700, color: 'var(--text-muted)', display: 'block', marginBottom: '6px' }}>
            Límite por tanda (Meta TIER_250)
          </label>
          <input
            type="number"
            min={1}
            max={1500}
            value={maxBatch}
            onChange={(e) => setMaxBatch(Math.min(1500, Math.max(1, parseInt(e.target.value, 10) || 220)))}
            style={{
              width: '100%',
              padding: '10px 12px',
              borderRadius: '10px',
              background: '#111218',
              border: '1px solid rgba(255,255,255,0.14)',
              color: '#fff',
              fontSize: '0.88rem',
              fontWeight: 700,
              marginBottom: 0
            }}
          />
        </div>
      </div>

      {/* Aviso TIER_250 Meta + Progreso en vivo si hay un envío corriendo */}
      <div
        className="glass-panel"
        style={{
          padding: '12px 16px',
          borderRadius: '14px',
          marginBottom: '18px',
          border: '1px solid rgba(59,130,246,0.35)',
          background: 'rgba(59,130,246,0.08)',
          fontSize: '0.78rem',
          color: '#bfdbfe',
          lineHeight: 1.5
        }}
      >
        <strong>ℹ️ Límite actual de Meta WhatsApp (TIER_250):</strong> Tu línea oficial permite hasta <strong>250 destinatarios nuevos cada 24h</strong> (dejamos <strong>220</strong> por tanda para no bloquear respuestas de Ads ni boletos QR). Si tu grupo supera 220, envías 220 hoy y mañana vuelves a dar clic para enviar automáticamente solo a los faltantes.
      </div>

      {processingLog && (
        <div
          className="glass-panel"
          style={{
            padding: '14px 18px',
            borderRadius: '14px',
            marginBottom: '18px',
            border: '1px solid rgba(245,158,11,0.45)',
            background: 'rgba(245,158,11,0.1)'
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px', fontSize: '0.84rem', fontWeight: 800, color: '#fbbf24' }}>
            <span>⏳ Enviando tanda ({processingLog.target_group === 'DISPATCHED' ? 'Pendientes' : 'Entregados'}) en segundo plano con KAI...</span>
            <span>{processingLog.sent_count || 0} / {processingLog.total_targeted || 0} enviados ({processingLog.details?.progress_pct || 0}%)</span>
          </div>
          <div style={{ width: '100%', height: '8px', borderRadius: '999px', background: 'rgba(0,0,0,0.4)', overflow: 'hidden' }}>
            <div style={{ width: `${processingLog.details?.progress_pct || 5}%`, height: '100%', background: '#fbbf24', transition: 'width 0.4s ease' }} />
          </div>
        </div>
      )}

      {/* Dos paneles separados: Pendientes vs Entregados */}
      {loadingCampaigns ? (
        <div className="spinner" style={{ margin: '60px auto' }}></div>
      ) : !selectedCampaign ? (
        <div className="glass-panel" style={{ padding: '40px', textAlign: 'center', color: 'var(--text-muted)' }}>
          <AlertCircle size={38} style={{ margin: '0 auto 10px', opacity: 0.4 }} />
          <p style={{ margin: 0 }}>No tienes campañas de logística disponibles todavía.</p>
        </div>
      ) : (
        <>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: '18px', marginBottom: '24px' }}>
            <GroupMessageCard
              groupKey="DISPATCHED"
              title="1. Asignados / Pendientes de Entrega"
              subtitle="Personas con cartones o ítems aún sin entregar"
              accentColor="#f59e0b"
              icon={Clock}
              totalContacts={counts.pending_total || 0}
              totalWhatsapp={counts.pending_whatsapp || 0}
              newWhatsapp={counts.pending_new_whatsapp || 0}
              message={pendingMessage}
              onChangeMessage={setPendingMessage}
              skipAlreadySent={skipPendingSent}
              onToggleSkip={setSkipPendingSent}
              templateName={templateName}
              senderBrand={senderBrand}
              campaignName={selectedCampaign.name}
              unitCostUsd={unitCost}
              maxBatch={maxBatch}
              saving={savingDraft}
              sending={sendingGroup === 'DISPATCHED'}
              onSaveDraft={handleSaveDrafts}
              onApproveAndSend={() => handleApproveAndSend('DISPATCHED')}
            />

            <GroupMessageCard
              groupKey="RECEIVED"
              title="2. Ya Entregaron (Completados)"
              subtitle="Personas que ya devolvieron todos sus ítems"
              accentColor="#10b981"
              icon={CheckCircle2}
              totalContacts={counts.delivered_total || 0}
              totalWhatsapp={counts.delivered_whatsapp || 0}
              newWhatsapp={counts.delivered_new_whatsapp || 0}
              message={deliveredMessage}
              onChangeMessage={setDeliveredMessage}
              skipAlreadySent={skipDeliveredSent}
              onToggleSkip={setSkipDeliveredSent}
              templateName={templateName}
              senderBrand={senderBrand}
              campaignName={selectedCampaign.name}
              unitCostUsd={unitCost}
              maxBatch={maxBatch}
              saving={savingDraft}
              sending={sendingGroup === 'RECEIVED'}
              onSaveDraft={handleSaveDrafts}
              onApproveAndSend={() => handleApproveAndSend('RECEIVED')}
            />
          </div>

          {/* Historial de envíos y respaldo de consumo Meta */}
          <div className="glass-panel" style={{ padding: '18px', borderRadius: '16px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px', flexWrap: 'wrap', gap: '8px' }}>
              <h3 style={{ margin: 0, fontSize: '1rem', fontWeight: 800, color: '#fff', display: 'flex', alignItems: 'center', gap: '8px' }}>
                <Sparkles size={16} color="var(--accent)" /> Historial de Envíos & Respaldo de Costos ({selectedCampaign.name})
              </h3>
              <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>
                Últimos {logs.length} envíos registrados
              </span>
            </div>

            {logs.length === 0 ? (
              <p style={{ margin: 0, fontSize: '0.82rem', color: 'var(--text-muted)', padding: '14px 0' }}>
                Aún no se han realizado envíos masivos para esta campaña.
              </p>
            ) : (
              <div style={{ overflowX: 'auto' }}>
                <table style={{ width: '100%', minWidth: '620px', borderCollapse: 'collapse', fontSize: '0.8rem', textAlign: 'left' }}>
                  <thead>
                    <tr style={{ borderBottom: '1px solid rgba(255,255,255,0.1)', color: 'var(--text-muted)' }}>
                      <th style={{ padding: '8px' }}>Fecha</th>
                      <th style={{ padding: '8px' }}>Grupo</th>
                      <th style={{ padding: '8px' }}>Enviados / Fallidos</th>
                      <th style={{ padding: '8px' }}>Costo Meta (USD)</th>
                      <th style={{ padding: '8px' }}>Aprobado por</th>
                      <th style={{ padding: '8px' }}>Mensaje</th>
                    </tr>
                  </thead>
                  <tbody>
                    {logs.map(l => (
                      <tr key={l.id} style={{ borderBottom: '1px solid rgba(255,255,255,0.05)' }}>
                        <td style={{ padding: '8px', color: '#cbd5e1', whiteSpace: 'nowrap' }}>
                          {new Date(l.created_at).toLocaleString('es-EC', { dateStyle: 'short', timeStyle: 'short' })}
                        </td>
                        <td style={{ padding: '8px' }}>
                          <span
                            style={{
                              padding: '3px 8px',
                              borderRadius: '6px',
                              fontSize: '0.72rem',
                              fontWeight: 700,
                              background: l.target_group === 'DISPATCHED' ? 'rgba(245,158,11,0.15)' : 'rgba(16,185,129,0.15)',
                              color: l.target_group === 'DISPATCHED' ? '#fbbf24' : '#34d399'
                            }}
                          >
                            {l.target_group === 'DISPATCHED' ? 'Pendientes' : 'Entregados'}
                          </span>
                        </td>
                        <td style={{ padding: '8px', color: '#fff' }}>
                          <strong>{l.sent_count}</strong> enviados
                          {Number(l.failed_count || 0) > 0 && (
                            <span style={{ color: '#f87171', marginLeft: '6px' }}>({l.failed_count} fallidos)</span>
                          )}
                        </td>
                        <td style={{ padding: '8px', color: 'var(--accent)', fontWeight: 800 }}>
                          ${Number(l.estimated_cost_usd || 0).toFixed(2)}
                        </td>
                        <td style={{ padding: '8px', color: 'var(--text-muted)' }}>
                          {l.sent_by_name || 'Admin'}
                        </td>
                        <td style={{ padding: '8px', color: '#cbd5e1', maxWidth: '300px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={l.message_text}>
                          {l.message_text}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
};

export default LogisticsMessages;
