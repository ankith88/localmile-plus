import React, { useEffect, useMemo, useState } from 'react';
import {
  Search,
  Filter,
  PackageCheck,
  Scale,
  Calendar,
  Clock,
  Download,
  X,
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  ChevronUp,
  Upload,
  FileImage,
  RefreshCw,
  Edit2,
  Trash2,
  LogOut,
  FileSpreadsheet,
  ArrowLeft,
} from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import {
  collection,
  deleteDoc,
  doc,
  getDocs,
  orderBy,
  query,
  serverTimestamp,
  updateDoc,
} from 'firebase/firestore';
import { deleteObject, ref } from 'firebase/storage';
import { auth, db, storage } from '../../firebase/config';
import { useLpo } from '../../context/LpoContext';
import { compressImage } from '../../utils/imageCompression';
import {
  fetchTargetCompanyName,
  formatOperatorServiceName,
  TARGET_COMPANY_ID,
  uploadProofBlob,
} from '../../utils/operatorAccess';
import {
  buildSubcustomerSummaries,
  exportDetailedProofsCsv,
  exportSubcustomerSummaryCsv,
  type ProofExportRow,
  type ProofFileEntry,
} from '../../utils/proofExport';
import LoadingScreen from '../../components/LoadingScreen';
import './ProofUploadPage.css';

const OperatorProofsPage: React.FC = () => {
  const navigate = useNavigate();
  const { user, userData } = useLpo();

  const [proofs, setProofs] = useState<ProofExportRow[]>([]);
  const [companyName, setCompanyName] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [viewMode, setViewMode] = useState<'summary' | 'records'>('summary');
  const [expandedSubcustomerIds, setExpandedSubcustomerIds] = useState<Record<string, boolean>>({});

  const [searchTerm, setSearchTerm] = useState('');
  const [subcustomerFilter, setSubcustomerFilter] = useState('all');
  const [proofTypeFilter, setProofTypeFilter] = useState<'all' | 'pod' | 'excess_weight'>('all');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');

  // Lightbox state
  const [lightboxImages, setLightboxImages] = useState<string[]>([]);
  const [lightboxIndex, setLightboxIndex] = useState(0);
  const [lightboxTitle, setLightboxTitle] = useState('');

  // Edit / Delete state
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [editingProof, setEditingProof] = useState<ProofExportRow | null>(null);
  const [editDate, setEditDate] = useState('');
  const [editTime, setEditTime] = useState('');
  const [editProofType, setEditProofType] = useState<'pod' | 'excess_weight'>('pod');
  const [editQty, setEditQty] = useState<number>(1);
  const [editNotes, setEditNotes] = useState('');
  const [editExistingFiles, setEditExistingFiles] = useState<ProofFileEntry[]>([]);
  const [editRemovedStoragePaths, setEditRemovedStoragePaths] = useState<string[]>([]);
  const [editNewFiles, setEditNewFiles] = useState<File[]>([]);
  const [editNewPreviews, setEditNewPreviews] = useState<string[]>([]);
  const [isSavingEdit, setIsSavingEdit] = useState(false);

  const fetchProofs = async () => {
    setLoading(true);
    setError(null);
    try {
      const q = query(
        collection(db, `companies/${TARGET_COMPANY_ID}/proof_uploads`),
        orderBy('createdAt', 'desc')
      );
      const snap = await getDocs(q);
      const items = snap.docs.map((d) => {
        const data = d.data();
        return {
          id: d.id,
          subcustomerId: data.subcustomerId || '',
          subcustomerName: data.subcustomerName || 'Unknown Subcustomer',
          serviceId: data.serviceId || '',
          serviceName: formatOperatorServiceName(data.serviceRawName || data.serviceName || 'General Service'),
          deliveryDate: data.deliveryDate || '',
          deliveryTime: data.deliveryTime || '',
          proofTimestamp: data.proofTimestamp || '',
          proofType: data.proofType === 'excess_weight' ? 'excess_weight' : 'pod',
          imageUrls: Array.isArray(data.imageUrls) ? data.imageUrls : [],
          files: Array.isArray(data.files) ? data.files : [],
          notes: data.notes || null,
          uploadedByEmail: data.uploadedByEmail || '',
          uploadedByName: data.uploadedByName || data.uploadedByEmail || 'Operator',
          excessWeightQty: typeof data.excessWeightQty === 'number' ? data.excessWeightQty : null,
          excessWeightUnitKg: typeof data.excessWeightUnitKg === 'number' ? data.excessWeightUnitKg : 16,
          excessWeightRateIncGst:
            typeof data.excessWeightRateIncGst === 'number' ? data.excessWeightRateIncGst : 3.85,
          excessWeightTotalIncGst:
            typeof data.excessWeightTotalIncGst === 'number' ? data.excessWeightTotalIncGst : null,
          createdAtMs: data.createdAt?.toMillis?.() || 0,
        } as ProofExportRow;
      });
      setProofs(items);
    } catch (err) {
      console.error('Error fetching proof uploads:', err);
      setError('Failed to load uploaded proofs. Please try again.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchTargetCompanyName().then(setCompanyName);
    fetchProofs();
  }, []);

  const subcustomerOptions = useMemo(() => {
    const map = new Map<string, string>();
    proofs.forEach((p) => {
      if (p.subcustomerId) {
        map.set(p.subcustomerId, p.subcustomerName);
      }
    });
    return Array.from(map.entries())
      .map(([id, name]) => ({ id, name }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [proofs]);

  const filteredProofs = useMemo(() => {
    return proofs.filter((p) => {
      if (subcustomerFilter !== 'all' && p.subcustomerId !== subcustomerFilter) return false;
      if (proofTypeFilter !== 'all' && p.proofType !== proofTypeFilter) return false;
      if (dateFrom && p.deliveryDate && p.deliveryDate < dateFrom) return false;
      if (dateTo && p.deliveryDate && p.deliveryDate > dateTo) return false;

      if (searchTerm.trim()) {
        const q = searchTerm.trim().toLowerCase();
        const hay = [
          p.subcustomerName,
          p.serviceName,
          p.notes || '',
          p.uploadedByEmail || '',
          p.uploadedByName || '',
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }

      return true;
    });
  }, [proofs, subcustomerFilter, proofTypeFilter, dateFrom, dateTo, searchTerm]);

  const subcustomerSummaries = useMemo(
    () => buildSubcustomerSummaries(filteredProofs),
    [filteredProofs]
  );

  const stats = useMemo(() => {
    const podCount = filteredProofs.filter((p) => p.proofType === 'pod').length;
    const excessRows = filteredProofs.filter((p) => p.proofType === 'excess_weight');
    const excessQty = excessRows.reduce((sum, r) => sum + (r.excessWeightQty || 0), 0);
    const excessCharge = excessRows.reduce(
      (sum, r) =>
        sum + (r.excessWeightTotalIncGst ?? (r.excessWeightQty || 0) * (r.excessWeightRateIncGst || 3.85)),
      0
    );
    return {
      total: filteredProofs.length,
      podCount,
      excessCount: excessRows.length,
      excessQty,
      excessCharge: Number(excessCharge.toFixed(2)),
    };
  }, [filteredProofs]);

  const toggleSubcustomerExpand = (key: string) => {
    setExpandedSubcustomerIds((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const openLightbox = (images: string[], index: number, title: string) => {
    setLightboxImages(images);
    setLightboxIndex(index);
    setLightboxTitle(title);
  };

  const closeLightbox = () => {
    setLightboxImages([]);
    setLightboxIndex(0);
    setLightboxTitle('');
  };

  const handleDeleteProof = async (proof: ProofExportRow) => {
    const confirmed = window.confirm(
      `Delete this ${proof.proofType === 'pod' ? 'Proof of Delivery' : 'Proof of Excess Weight'} for ${proof.subcustomerName}? This cannot be undone.`
    );
    if (!confirmed) return;

    setDeletingId(proof.id);
    setError(null);
    try {
      const storagePaths = (proof.files || [])
        .map((f) => f.storagePath)
        .filter((p): p is string => Boolean(p));

      await Promise.all(
        storagePaths.map((path) =>
          deleteObject(ref(storage, path)).catch((err) => {
            console.warn('Could not delete storage file:', path, err);
          })
        )
      );

      await deleteDoc(doc(db, `companies/${TARGET_COMPANY_ID}/proof_uploads`, proof.id));
      setProofs((prev) => prev.filter((p) => p.id !== proof.id));
    } catch (err) {
      console.error('Error deleting proof:', err);
      setError('Failed to delete proof record. Please try again.');
    } finally {
      setDeletingId(null);
    }
  };

  const openEditModal = (proof: ProofExportRow) => {
    setEditingProof(proof);
    setEditDate(proof.deliveryDate || '');
    setEditTime(proof.deliveryTime || '');
    setEditProofType(proof.proofType);
    setEditQty(proof.excessWeightQty || 1);
    setEditNotes(proof.notes || '');
    const initialFiles: ProofFileEntry[] =
      proof.files && proof.files.length > 0
        ? proof.files
        : proof.imageUrls.map((url) => ({ url }));
    setEditExistingFiles(initialFiles);
    setEditRemovedStoragePaths([]);
    setEditNewFiles([]);
    setEditNewPreviews([]);
  };

  const closeEditModal = () => {
    editNewPreviews.forEach((url) => URL.revokeObjectURL(url));
    setEditingProof(null);
    setEditNewFiles([]);
    setEditNewPreviews([]);
    setEditRemovedStoragePaths([]);
  };

  const handleRemoveExistingEditFile = (index: number) => {
    const target = editExistingFiles[index];
    if (target?.storagePath) {
      setEditRemovedStoragePaths((prev) => [...prev, target.storagePath!]);
    }
    setEditExistingFiles((prev) => prev.filter((_, i) => i !== index));
  };

  const handleAddEditFiles = (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    const imgs = Array.from(fileList).filter((f) => f.type.startsWith('image/'));
    if (imgs.length === 0) return;
    const previews = imgs.map((f) => URL.createObjectURL(f));
    setEditNewFiles((prev) => [...prev, ...imgs]);
    setEditNewPreviews((prev) => [...prev, ...previews]);
  };

  const handleRemoveNewEditFile = (index: number) => {
    URL.revokeObjectURL(editNewPreviews[index]);
    setEditNewFiles((prev) => prev.filter((_, i) => i !== index));
    setEditNewPreviews((prev) => prev.filter((_, i) => i !== index));
  };

  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingProof) return;
    if (editExistingFiles.length === 0 && editNewFiles.length === 0) {
      alert('At least one proof image is required.');
      return;
    }

    setIsSavingEdit(true);
    setError(null);
    try {
      await Promise.all(
        editRemovedStoragePaths.map((path) =>
          deleteObject(ref(storage, path)).catch((err) => {
            console.warn('Could not delete removed storage file:', path, err);
          })
        )
      );

      const uploadedNew: ProofFileEntry[] = [];
      const ts = Date.now();
      for (let i = 0; i < editNewFiles.length; i++) {
        const file = editNewFiles[i];
        const compressed = await compressImage(file);
        const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, '_');
        const storagePath = `proof_uploads/${TARGET_COMPANY_ID}/${editingProof.subcustomerId}/${editProofType}/${ts}_edit_${i}_${safeName}.jpg`;
        const url = await uploadProofBlob(storagePath, compressed);
        uploadedNew.push({
          url,
          storagePath,
          name: file.name,
          size: compressed.size,
        });
      }

      const finalFiles = [...editExistingFiles, ...uploadedNew];
      const finalUrls = finalFiles.map((f) => f.url);
      const isExcess = editProofType === 'excess_weight';
      const normalizedQty = isExcess ? Math.max(1, Math.floor(editQty)) : null;
      const totalIncGst =
        isExcess && normalizedQty !== null ? Number((normalizedQty * 3.85).toFixed(2)) : null;
      const proofTimestamp =
        editDate && editTime ? new Date(`${editDate}T${editTime}:00`).toISOString() : editingProof.proofTimestamp || '';

      await updateDoc(doc(db, `companies/${TARGET_COMPANY_ID}/proof_uploads`, editingProof.id), {
        deliveryDate: editDate,
        deliveryTime: editTime,
        proofTimestamp,
        proofType: editProofType,
        excessWeightQty: normalizedQty,
        excessWeightUnitKg: isExcess ? 16 : null,
        excessWeightRateIncGst: isExcess ? 3.85 : null,
        excessWeightTotalIncGst: totalIncGst,
        notes: editNotes.trim() || null,
        files: finalFiles,
        imageUrls: finalUrls,
        updatedAt: serverTimestamp(),
        updatedBy: userData?.email || user?.email || 'operator',
      });

      setProofs((prev) =>
        prev.map((p) =>
          p.id === editingProof.id
            ? {
                ...p,
                deliveryDate: editDate,
                deliveryTime: editTime,
                proofTimestamp,
                proofType: editProofType,
                excessWeightQty: normalizedQty,
                excessWeightUnitKg: isExcess ? 16 : null,
                excessWeightRateIncGst: isExcess ? 3.85 : null,
                excessWeightTotalIncGst: totalIncGst,
                notes: editNotes.trim() || null,
                files: finalFiles,
                imageUrls: finalUrls,
              }
            : p
        )
      );

      closeEditModal();
    } catch (err) {
      console.error('Error updating proof:', err);
      setError('Failed to update proof record. Please try again.');
    } finally {
      setIsSavingEdit(false);
    }
  };

  const handleLogout = async () => {
    await auth.signOut();
    navigate('/operator/signin');
  };

  if (loading) {
    return <LoadingScreen message="Loading Proof Records..." />;
  }

  const brandInitials = (companyName || 'LM')
    .split(/\s+/)
    .map((w) => w[0])
    .join('')
    .substring(0, 2)
    .toUpperCase();

  const renderProofCard = (proof: ProofExportRow) => (
    <div
      key={proof.id}
      style={{
        padding: '16px',
        borderRadius: '12px',
        backgroundColor: '#ffffff',
        border: '1px solid rgba(26, 61, 51, 0.12)',
        display: 'flex',
        flexDirection: 'column',
        gap: '10px',
      }}
    >
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'flex-start',
          justifyContent: 'space-between',
          gap: '10px',
        }}
      >
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <h3 style={{ margin: 0, fontSize: '1rem', fontWeight: 800, color: '#1A3D33' }}>
              {proof.subcustomerName}
            </h3>
            <span
              className={`proof-badge ${
                proof.proofType === 'pod' ? 'proof-badge--pod' : 'proof-badge--excess'
              }`}
              style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}
            >
              {proof.proofType === 'pod' ? <PackageCheck size={12} /> : <Scale size={12} />}
              <span>{proof.proofType === 'pod' ? 'Proof of Delivery' : 'Proof of Excess Weight'}</span>
            </span>
          </div>

          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              gap: '14px',
              marginTop: '6px',
              fontSize: '0.84rem',
              color: '#2A4E43',
              fontVariantNumeric: 'tabular-nums',
            }}
          >
            <span>
              <strong>Service:</strong> {proof.serviceName}
            </span>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
              <Calendar size={14} />
              <span>{proof.deliveryDate || 'N/A'}</span>
            </span>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
              <Clock size={14} />
              <span>{proof.deliveryTime || 'N/A'}</span>
            </span>
            <span>
              <strong>Uploaded by:</strong> {proof.uploadedByName || proof.uploadedByEmail}
            </span>
            {proof.proofType === 'excess_weight' && proof.excessWeightQty ? (
              <span style={{ color: '#7c5220', fontWeight: 700 }}>
                Qty: {proof.excessWeightQty} × {proof.excessWeightUnitKg || 16}kg (
                {proof.excessWeightQty * (proof.excessWeightUnitKg || 16)}kg extra) • A$
                {(
                  proof.excessWeightTotalIncGst ??
                  proof.excessWeightQty * (proof.excessWeightRateIncGst || 3.85)
                ).toFixed(2)}{' '}
                inc GST
              </span>
            ) : null}
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <button
            type="button"
            className="proof-nav-btn"
            style={{ minHeight: '34px', padding: '6px 11px', fontSize: '0.8rem' }}
            onClick={() => openEditModal(proof)}
          >
            <Edit2 size={14} />
            <span>Edit</span>
          </button>
          <button
            type="button"
            className="proof-nav-btn proof-nav-btn--danger"
            style={{ minHeight: '34px', padding: '6px 11px', fontSize: '0.8rem' }}
            disabled={deletingId === proof.id}
            onClick={() => handleDeleteProof(proof)}
          >
            <Trash2 size={14} />
            <span>{deletingId === proof.id ? 'Deleting…' : 'Delete'}</span>
          </button>
        </div>
      </div>

      {proof.notes && (
        <div
          style={{
            padding: '8px 12px',
            borderRadius: '8px',
            background: '#f7faf7',
            border: '1px solid rgba(26, 61, 51, 0.1)',
            fontSize: '0.85rem',
            color: '#1A3D33',
          }}
        >
          <strong>Notes:</strong> {proof.notes}
        </div>
      )}

      {proof.imageUrls.length > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
          {proof.imageUrls.map((url, idx) => (
            <button
              key={idx}
              type="button"
              onClick={() =>
                openLightbox(
                  proof.imageUrls,
                  idx,
                  `${proof.subcustomerName} — ${
                    proof.proofType === 'pod' ? 'Proof of Delivery' : 'Excess Weight'
                  }`
                )
              }
              style={{
                width: '84px',
                height: '84px',
                padding: 0,
                borderRadius: '9px',
                overflow: 'hidden',
                border: '1px solid rgba(26, 61, 51, 0.18)',
                cursor: 'pointer',
                background: '#f7faf7',
              }}
            >
              <img
                src={url}
                alt={`Proof ${idx + 1}`}
                style={{ width: '100%', height: '100%', objectFit: 'cover' }}
              />
            </button>
          ))}
        </div>
      )}
    </div>
  );

  return (
    <div className="proof-portal">
      {/* Top Bar */}
      <header className="proof-topbar">
        <div className="proof-topbar-inner">
          <div className="proof-brand">
            <div className="proof-brand-mark" aria-hidden="true">
              {brandInitials}
            </div>
            <div>
              <h1 className="proof-brand-title">{companyName || 'Proof Records'}</h1>
              <div className="proof-brand-meta">
                View &amp; Extract Proofs • Signed in as {userData?.email || user?.email}
              </div>
            </div>
          </div>

          <div className="proof-topbar-actions">
            <button
              type="button"
              className="proof-nav-btn"
              onClick={() => navigate('/operator/upload')}
            >
              <Upload size={15} />
              <span>Upload Proof</span>
            </button>
            {userData?.role !== 'operator' && (
              <button
                type="button"
                className="proof-nav-btn"
                onClick={() => navigate('/dashboard')}
              >
                <ArrowLeft size={15} />
                <span>Dashboard</span>
              </button>
            )}
            <button
              type="button"
              className="proof-nav-btn proof-nav-btn--danger"
              onClick={handleLogout}
            >
              <LogOut size={15} />
              <span>Sign Out</span>
            </button>
          </div>
        </div>
      </header>

      <main style={{ maxWidth: '1160px', margin: '0 auto', padding: '24px 24px 56px' }}>
        {/* KPI Strip */}
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))',
            gap: '14px',
            marginBottom: '20px',
          }}
        >
          <div className="proof-panel" style={{ padding: '18px 20px' }}>
            <div style={{ fontSize: '0.76rem', fontWeight: 700, color: '#2A4E43', textTransform: 'uppercase' }}>
              Total Submissions
            </div>
            <div style={{ fontSize: '1.65rem', fontWeight: 800, color: '#1A3D33', marginTop: '4px', fontVariantNumeric: 'tabular-nums' }}>
              {stats.total}
            </div>
          </div>
          <div className="proof-panel" style={{ padding: '18px 20px' }}>
            <div style={{ fontSize: '0.76rem', fontWeight: 700, color: '#095c7b', textTransform: 'uppercase' }}>
              Proof of Delivery
            </div>
            <div style={{ fontSize: '1.65rem', fontWeight: 800, color: '#095c7b', marginTop: '4px', fontVariantNumeric: 'tabular-nums' }}>
              {stats.podCount}
            </div>
          </div>
          <div className="proof-panel" style={{ padding: '18px 20px' }}>
            <div style={{ fontSize: '0.76rem', fontWeight: 700, color: '#7c5220', textTransform: 'uppercase' }}>
              Excess Weight Proofs
            </div>
            <div style={{ fontSize: '1.65rem', fontWeight: 800, color: '#7c5220', marginTop: '4px', fontVariantNumeric: 'tabular-nums' }}>
              {stats.excessCount}
            </div>
          </div>
          <div className="proof-panel" style={{ padding: '18px 20px' }}>
            <div style={{ fontSize: '0.76rem', fontWeight: 700, color: '#7c5220', textTransform: 'uppercase' }}>
              Total Excess Qty &amp; Charge
            </div>
            <div style={{ fontSize: '1.35rem', fontWeight: 800, color: '#7c5220', marginTop: '6px', fontVariantNumeric: 'tabular-nums' }}>
              {stats.excessQty} × 16kg • A${stats.excessCharge.toFixed(2)}
            </div>
          </div>
        </div>

        {/* Filters & Extract Bar */}
        <section className="proof-panel" style={{ padding: '20px', marginBottom: '20px' }}>
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(175px, 1fr))',
              gap: '12px',
              alignItems: 'end',
            }}
          >
            <div>
              <label htmlFor="op-search" className="proof-sublabel">
                Search
              </label>
              <div className="proof-search-wrap">
                <Search size={15} className="proof-search-icon" />
                <input
                  id="op-search"
                  type="text"
                  className="proof-input proof-input--with-icon"
                  placeholder="Subcustomer, service, notes..."
                  value={searchTerm}
                  onChange={(e) => setSearchTerm(e.target.value)}
                />
              </div>
            </div>

            <div>
              <label htmlFor="op-subcustomer" className="proof-sublabel">
                Subcustomer
              </label>
              <select
                id="op-subcustomer"
                className="proof-select"
                value={subcustomerFilter}
                onChange={(e) => setSubcustomerFilter(e.target.value)}
              >
                <option value="all">All Subcustomers ({subcustomerOptions.length})</option>
                {subcustomerOptions.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label htmlFor="op-type" className="proof-sublabel">
                <Filter size={12} />
                <span>Proof Type</span>
              </label>
              <select
                id="op-type"
                className="proof-select"
                value={proofTypeFilter}
                onChange={(e) => setProofTypeFilter(e.target.value as 'all' | 'pod' | 'excess_weight')}
              >
                <option value="all">All Types</option>
                <option value="pod">Proof of Delivery</option>
                <option value="excess_weight">Proof of Excess Weight</option>
              </select>
            </div>

            <div>
              <label htmlFor="op-from" className="proof-sublabel">
                From Date
              </label>
              <input
                id="op-from"
                type="date"
                className="proof-input"
                value={dateFrom}
                onChange={(e) => setDateFrom(e.target.value)}
              />
            </div>

            <div>
              <label htmlFor="op-to" className="proof-sublabel">
                To Date
              </label>
              <input
                id="op-to"
                type="date"
                className="proof-input"
                value={dateTo}
                onChange={(e) => setDateTo(e.target.value)}
              />
            </div>
          </div>

          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '12px',
              marginTop: '16px',
              paddingTop: '16px',
              borderTop: '1px solid rgba(26, 61, 51, 0.08)',
            }}
          >
            {/* View Mode Switcher */}
            <div
              style={{
                display: 'inline-flex',
                gap: '6px',
                padding: '4px',
                borderRadius: '10px',
                background: '#eef4ee',
                border: '1px solid rgba(26, 61, 51, 0.12)',
              }}
            >
              <button
                type="button"
                onClick={() => setViewMode('summary')}
                style={{
                  padding: '8px 14px',
                  borderRadius: '8px',
                  background: viewMode === 'summary' ? '#ffffff' : 'transparent',
                  color: '#1A3D33',
                  fontWeight: 700,
                  fontSize: '0.84rem',
                  boxShadow: viewMode === 'summary' ? '0 2px 6px rgba(26, 61, 51, 0.08)' : 'none',
                }}
              >
                Per Subcustomer ({subcustomerSummaries.length})
              </button>
              <button
                type="button"
                onClick={() => setViewMode('records')}
                style={{
                  padding: '8px 14px',
                  borderRadius: '8px',
                  background: viewMode === 'records' ? '#ffffff' : 'transparent',
                  color: '#1A3D33',
                  fontWeight: 700,
                  fontSize: '0.84rem',
                  boxShadow: viewMode === 'records' ? '0 2px 6px rgba(26, 61, 51, 0.08)' : 'none',
                }}
              >
                All Proof Records ({filteredProofs.length})
              </button>
            </div>

            {/* Extract Buttons */}
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
              <button
                type="button"
                className="proof-nav-btn"
                onClick={fetchProofs}
              >
                <RefreshCw size={15} />
                <span>Refresh</span>
              </button>
              <button
                type="button"
                className="proof-nav-btn"
                disabled={subcustomerSummaries.length === 0}
                onClick={() => exportSubcustomerSummaryCsv(subcustomerSummaries)}
              >
                <FileSpreadsheet size={15} />
                <span>Extract Per-Subcustomer CSV</span>
              </button>
              <button
                type="button"
                className="proof-capture-btn proof-capture-btn--primary"
                style={{ minHeight: '40px', padding: '8px 14px', fontSize: '0.85rem' }}
                disabled={filteredProofs.length === 0}
                onClick={() => exportDetailedProofsCsv(filteredProofs)}
              >
                <Download size={15} />
                <span>Extract Detailed CSV</span>
              </button>
            </div>
          </div>
        </section>

        {error && (
          <div className="proof-alert proof-alert--error" style={{ marginBottom: '16px' }}>
            {error}
          </div>
        )}

        {/* Content Area */}
        {filteredProofs.length === 0 ? (
          <div className="proof-panel" style={{ textAlign: 'center', padding: '44px 20px' }}>
            <FileImage size={40} color="#2A4E43" style={{ opacity: 0.5, marginBottom: '10px' }} />
            <h3 style={{ margin: '0 0 6px', color: '#1A3D33' }}>No Proof Records Found</h3>
            <p style={{ margin: 0, color: '#2A4E43', fontSize: '0.9rem' }}>
              Adjust your filters or upload a new Proof of Delivery or Excess Weight image.
            </p>
          </div>
        ) : viewMode === 'summary' ? (
          <div className="proof-panel" style={{ padding: 0, overflow: 'hidden' }}>
            <div style={{ overflowX: 'auto' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                <thead>
                  <tr style={{ background: '#f7faf7', borderBottom: '1px solid rgba(26, 61, 51, 0.1)' }}>
                    <th style={{ textAlign: 'left', padding: '14px 18px', fontSize: '0.74rem', fontWeight: 700, textTransform: 'uppercase', color: '#2A4E43' }}>
                      Subcustomer
                    </th>
                    <th style={{ textAlign: 'right', padding: '14px 16px', fontSize: '0.74rem', fontWeight: 700, textTransform: 'uppercase', color: '#095c7b' }}>
                      POD Count
                    </th>
                    <th style={{ textAlign: 'right', padding: '14px 16px', fontSize: '0.74rem', fontWeight: 700, textTransform: 'uppercase', color: '#7c5220' }}>
                      Excess Proofs
                    </th>
                    <th style={{ textAlign: 'right', padding: '14px 16px', fontSize: '0.74rem', fontWeight: 700, textTransform: 'uppercase', color: '#7c5220' }}>
                      Total Excess Qty
                    </th>
                    <th style={{ textAlign: 'right', padding: '14px 16px', fontSize: '0.74rem', fontWeight: 700, textTransform: 'uppercase', color: '#7c5220' }}>
                      Charge (Inc GST)
                    </th>
                    <th style={{ textAlign: 'left', padding: '14px 16px', fontSize: '0.74rem', fontWeight: 700, textTransform: 'uppercase', color: '#2A4E43' }}>
                      Dates
                    </th>
                    <th style={{ textAlign: 'right', padding: '14px 18px', fontSize: '0.74rem', fontWeight: 700, textTransform: 'uppercase', color: '#2A4E43' }}>
                      Entries
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {subcustomerSummaries.map((sum) => {
                    const isExpanded = Boolean(expandedSubcustomerIds[sum.subcustomerId]);
                    return (
                      <React.Fragment key={sum.subcustomerId}>
                        <tr style={{ borderBottom: '1px solid rgba(26, 61, 51, 0.08)' }}>
                          <td style={{ padding: '14px 18px', fontWeight: 700, color: '#1A3D33' }}>
                            {sum.subcustomerName}
                          </td>
                          <td style={{ padding: '14px 16px', textAlign: 'right', fontWeight: 700, color: '#095c7b', fontVariantNumeric: 'tabular-nums' }}>
                            {sum.podCount}
                          </td>
                          <td style={{ padding: '14px 16px', textAlign: 'right', fontWeight: 700, color: '#7c5220', fontVariantNumeric: 'tabular-nums' }}>
                            {sum.excessWeightCount}
                          </td>
                          <td style={{ padding: '14px 16px', textAlign: 'right', fontWeight: 700, color: '#1A3D33', fontVariantNumeric: 'tabular-nums' }}>
                            {sum.totalExcessWeightQty > 0
                              ? `${sum.totalExcessWeightQty} (${sum.totalExtraKg}kg)`
                              : '—'}
                          </td>
                          <td style={{ padding: '14px 16px', textAlign: 'right', fontWeight: 700, color: '#7c5220', fontVariantNumeric: 'tabular-nums' }}>
                            {sum.totalExcessChargeIncGst > 0
                              ? `A$${sum.totalExcessChargeIncGst.toFixed(2)}`
                              : '—'}
                          </td>
                          <td style={{ padding: '14px 16px', fontSize: '0.82rem', color: '#2A4E43', fontVariantNumeric: 'tabular-nums' }}>
                            {sum.dates.slice(0, 3).join(', ')}
                            {sum.dates.length > 3 ? ` +${sum.dates.length - 3} more` : ''}
                          </td>
                          <td style={{ padding: '14px 18px', textAlign: 'right' }}>
                            <button
                              type="button"
                              className="proof-nav-btn"
                              style={{ minHeight: '34px', padding: '6px 10px', fontSize: '0.8rem' }}
                              onClick={() => toggleSubcustomerExpand(sum.subcustomerId)}
                            >
                              {isExpanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                              <span>{isExpanded ? 'Hide' : `View (${sum.totalSubmissions})`}</span>
                            </button>
                          </td>
                        </tr>
                        {isExpanded && (
                          <tr style={{ background: '#f7faf7' }}>
                            <td colSpan={7} style={{ padding: '14px 18px' }}>
                              <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                                {sum.rows.map(renderProofCard)}
                              </div>
                            </td>
                          </tr>
                        )}
                      </React.Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            {filteredProofs.map(renderProofCard)}
          </div>
        )}
      </main>

      {/* Edit Proof Modal */}
      {editingProof && (
        <div
          onClick={closeEditModal}
          style={{
            position: 'fixed',
            inset: 0,
            background: 'rgba(26, 61, 51, 0.55)',
            zIndex: 9998,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: '16px',
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="proof-panel"
            style={{
              width: '100%',
              maxWidth: '580px',
              maxHeight: '90vh',
              overflowY: 'auto',
              padding: '24px',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '16px' }}>
              <div>
                <h2 style={{ margin: 0, fontSize: '1.2rem', fontWeight: 700 }}>Edit Proof Entry</h2>
                <div style={{ fontSize: '0.84rem', color: '#2A4E43', marginTop: '2px' }}>
                  {editingProof.subcustomerName} • {editingProof.serviceName}
                </div>
              </div>
              <button
                type="button"
                onClick={closeEditModal}
                style={{
                  background: '#eef4ee',
                  border: 'none',
                  borderRadius: '50%',
                  width: '32px',
                  height: '32px',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  cursor: 'pointer',
                }}
              >
                <X size={18} />
              </button>
            </div>

            <form onSubmit={handleSaveEdit} style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
              <div className="proof-datetime-grid">
                <div>
                  <label htmlFor="edit-proof-date" className="proof-sublabel">
                    Date
                  </label>
                  <input
                    id="edit-proof-date"
                    type="date"
                    className="proof-input"
                    value={editDate}
                    onChange={(e) => setEditDate(e.target.value)}
                    required
                  />
                </div>
                <div>
                  <label htmlFor="edit-proof-time" className="proof-sublabel">
                    Time
                  </label>
                  <input
                    id="edit-proof-time"
                    type="time"
                    className="proof-input"
                    value={editTime}
                    onChange={(e) => setEditTime(e.target.value)}
                    required
                  />
                </div>
              </div>

              <div>
                <label htmlFor="edit-proof-type" className="proof-sublabel">
                  Proof Type
                </label>
                <select
                  id="edit-proof-type"
                  className="proof-select"
                  value={editProofType}
                  onChange={(e) => setEditProofType(e.target.value as 'pod' | 'excess_weight')}
                >
                  <option value="pod">Proof of Delivery</option>
                  <option value="excess_weight">Proof of Excess Weight</option>
                </select>
              </div>

              {editProofType === 'excess_weight' && (
                <div className="proof-qty-box">
                  <label htmlFor="edit-proof-qty" style={{ fontSize: '0.82rem', fontWeight: 700, color: '#7c5220', display: 'block', marginBottom: '6px' }}>
                    Excess Weight Quantity (A$3.85 inc GST per extra 16kg)
                  </label>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px' }}>
                    <input
                      id="edit-proof-qty"
                      type="number"
                      inputMode="numeric"
                      min={1}
                      step={1}
                      className="proof-stepper-input"
                      value={editQty}
                      onChange={(e) => {
                        const v = parseInt(e.target.value, 10);
                        setEditQty(Number.isNaN(v) ? 1 : Math.max(1, v));
                      }}
                      required
                    />
                    <span style={{ fontSize: '0.86rem', fontWeight: 700, color: '#7c5220', fontVariantNumeric: 'tabular-nums' }}>
                      {editQty} × 16kg = A${(editQty * 3.85).toFixed(2)} inc GST
                    </span>
                  </div>
                </div>
              )}

              <div>
                <label htmlFor="edit-proof-notes" className="proof-sublabel">
                  Notes
                </label>
                <textarea
                  id="edit-proof-notes"
                  rows={2}
                  className="proof-textarea"
                  value={editNotes}
                  onChange={(e) => setEditNotes(e.target.value)}
                  placeholder="Optional notes..."
                />
              </div>

              <div>
                <div className="proof-sublabel">
                  Proof Images ({editExistingFiles.length + editNewFiles.length})
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', marginBottom: '10px' }}>
                  {editExistingFiles.map((f, idx) => (
                    <div key={`ex_${idx}`} className="proof-preview-item" style={{ width: '76px', height: '76px' }}>
                      <img src={f.url} alt={`Existing ${idx + 1}`} />
                      <button
                        type="button"
                        className="proof-preview-remove"
                        onClick={() => handleRemoveExistingEditFile(idx)}
                      >
                        <X size={12} />
                      </button>
                    </div>
                  ))}
                  {editNewPreviews.map((src, idx) => (
                    <div key={`new_${idx}`} className="proof-preview-item" style={{ width: '76px', height: '76px', border: '2px solid #095c7b' }}>
                      <img src={src} alt={`New ${idx + 1}`} />
                      <button
                        type="button"
                        className="proof-preview-remove"
                        onClick={() => handleRemoveNewEditFile(idx)}
                      >
                        <X size={12} />
                      </button>
                    </div>
                  ))}
                </div>
                <input
                  type="file"
                  accept="image/*"
                  multiple
                  onChange={(e) => {
                    handleAddEditFiles(e.target.files);
                    e.target.value = '';
                  }}
                />
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px', marginTop: '6px' }}>
                <button type="button" className="proof-nav-btn" onClick={closeEditModal}>
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSavingEdit}
                  className="proof-submit-btn"
                  style={{ width: 'auto', minHeight: '40px', padding: '8px 18px' }}
                >
                  {isSavingEdit ? 'Saving…' : 'Save Changes'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Lightbox Modal */}
      {lightboxImages.length > 0 && (
        <div
          onClick={closeLightbox}
          style={{
            position: 'fixed',
            inset: 0,
            background: 'rgba(15, 23, 42, 0.88)',
            zIndex: 9999,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            padding: '20px',
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              width: '100%',
              maxWidth: '900px',
              display: 'flex',
              flexDirection: 'column',
              gap: '12px',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', color: '#ffffff' }}>
              <div style={{ fontWeight: 700, fontSize: '1rem' }}>
                {lightboxTitle} ({lightboxIndex + 1} / {lightboxImages.length})
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                <a
                  href={lightboxImages[lightboxIndex]}
                  target="_blank"
                  rel="noopener noreferrer"
                  download
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '6px',
                    padding: '6px 12px',
                    borderRadius: '8px',
                    background: 'rgba(255,255,255,0.15)',
                    color: '#ffffff',
                    textDecoration: 'none',
                    fontSize: '0.84rem',
                    fontWeight: 600,
                  }}
                >
                  <Download size={15} />
                  <span>Open / Download</span>
                </a>
                <button
                  type="button"
                  onClick={closeLightbox}
                  style={{
                    background: 'rgba(255,255,255,0.15)',
                    border: 'none',
                    borderRadius: '50%',
                    width: '34px',
                    height: '34px',
                    color: '#ffffff',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    cursor: 'pointer',
                  }}
                >
                  <X size={18} />
                </button>
              </div>
            </div>

            <div style={{ position: 'relative', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
              {lightboxImages.length > 1 && (
                <button
                  type="button"
                  onClick={() =>
                    setLightboxIndex((prev) => (prev - 1 + lightboxImages.length) % lightboxImages.length)
                  }
                  style={{
                    position: 'absolute',
                    left: '10px',
                    background: 'rgba(15, 23, 42, 0.7)',
                    color: '#ffffff',
                    border: 'none',
                    borderRadius: '50%',
                    width: '40px',
                    height: '40px',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    cursor: 'pointer',
                  }}
                >
                  <ChevronLeft size={22} />
                </button>
              )}

              <img
                src={lightboxImages[lightboxIndex]}
                alt="Proof full view"
                style={{
                  maxHeight: '78vh',
                  maxWidth: '100%',
                  borderRadius: '12px',
                  objectFit: 'contain',
                  background: '#0f172a',
                }}
              />

              {lightboxImages.length > 1 && (
                <button
                  type="button"
                  onClick={() => setLightboxIndex((prev) => (prev + 1) % lightboxImages.length)}
                  style={{
                    position: 'absolute',
                    right: '10px',
                    background: 'rgba(15, 23, 42, 0.7)',
                    color: '#ffffff',
                    border: 'none',
                    borderRadius: '50%',
                    width: '40px',
                    height: '40px',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    cursor: 'pointer',
                  }}
                >
                  <ChevronRight size={22} />
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default OperatorProofsPage;
