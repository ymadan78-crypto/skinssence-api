import React, { useState, useEffect, useCallback } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  ActivityIndicator,
  RefreshControl,
  Modal,
  TextInput,
  Alert,
  Linking,
  Platform
} from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import axios from 'axios';
import { Ionicons } from '@expo/vector-icons';
import DateTimePicker from '@react-native-community/datetimepicker';

const API_BASE_URL = 'https://skinssence-api-1.onrender.com';

export default function BridalHubScreen({ navigation }) {
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [stats, setStats] = useState({
    total_active: 0,
    urgent_count: 0,
    this_month_count: 0,
    marrying_this_week: 0,
    overdue_milestones: 0,
    completed_count: 0,
    total_package_value: 0,
    total_advance_collected: 0
  });
  const [cases, setCases] = useState([]);
  const [filterTab, setFilterTab] = useState('ALL_ACTIVE'); // ALL_ACTIVE, URGENT, THIS_MONTH, ON_TRACK, COMPLETED

  // Enroll existing/older patient modal
  const [enrollVisible, setEnrollVisible] = useState(false);
  const [patientQuery, setPatientQuery] = useState('');
  const [searchResults, setSearchResults] = useState([]);
  const [searching, setSearching] = useState(false);
  const [selectedPatient, setSelectedPatient] = useState(null);
  const [weddingDate, setWeddingDate] = useState(new Date(Date.now() + 30 * 86400000));
  const [showDatePicker, setShowDatePicker] = useState(false);
  const [planTitle, setPlanTitle] = useState('Customised Pre-Bridal Glow Protocol');
  const [packagePrice, setPackagePrice] = useState('');
  const [advancePaid, setAdvancePaid] = useState('');
  const [enrolling, setEnrolling] = useState(false);

  // Note modal
  const [noteModal, setNoteModal] = useState({ visible: false, item: null, markDone: false });
  const [noteText, setNoteText] = useState('');
  const [savingNote, setSavingNote] = useState(false);

  const loadHub = useCallback(async () => {
    try {
      const token = await AsyncStorage.getItem('userToken');
      const res = await axios.get(`${API_BASE_URL}/api/bridal/hub`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      setStats(res.data?.stats || {});
      setCases(res.data?.cases || []);
    } catch (e) {
      console.log('Bridal hub load error:', e.message);
      Alert.alert('Error', e.response?.data?.error || 'Could not load Bridal Hub.');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    const unsub = navigation.addListener('focus', loadHub);
    loadHub();
    return unsub;
  }, [navigation, loadHub]);

  const handleSearchPatients = async (q) => {
    setPatientQuery(q);
    if (!q || q.trim().length < 2) {
      setSearchResults([]);
      return;
    }
    setSearching(true);
    try {
      const token = await AsyncStorage.getItem('userToken');
      const res = await axios.get(`${API_BASE_URL}/api/patients/search?q=${encodeURIComponent(q.trim())}`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      setSearchResults(Array.isArray(res.data) ? res.data.slice(0, 10) : []);
    } catch (e) {
      setSearchResults([]);
    } finally {
      setSearching(false);
    }
  };

  const handleEnrollSubmit = async () => {
    if (!selectedPatient) {
      return Alert.alert('Select Patient', 'Please search and select an existing patient.');
    }
    setEnrolling(true);
    try {
      const token = await AsyncStorage.getItem('userToken');
      const wStr = weddingDate.toISOString().slice(0, 10);
      await axios.post(
        `${API_BASE_URL}/api/bridal/enroll`,
        {
          patient_id: selectedPatient.id,
          target_event_date: wStr,
          plan_title: planTitle.trim() || 'Customised Pre-Bridal Glow Protocol',
          agreed_package_price: parseFloat(packagePrice) || 0,
          advance_amount: parseFloat(advancePaid) || 0
        },
        { headers: { Authorization: `Bearer ${token}` } }
      );
      Alert.alert('Bridal Case Enrolled', `${selectedPatient.first_name} has been added to Bridal Hub with wedding date ${wStr}.`);
      setEnrollVisible(false);
      setSelectedPatient(null);
      setPatientQuery('');
      setSearchResults([]);
      setPackagePrice('');
      setAdvancePaid('');
      loadHub();
    } catch (e) {
      Alert.alert('Error', e.response?.data?.error || 'Failed to enroll bridal case.');
    } finally {
      setEnrolling(false);
    }
  };

  const handleSaveFollowup = async () => {
    const item = noteModal.item;
    if (!item) return;
    setSavingNote(true);
    try {
      const token = await AsyncStorage.getItem('userToken');
      await axios.post(
        `${API_BASE_URL}/api/bridal/${item.id}/followup`,
        {
          patient_id: item.patient_id,
          action_type: noteModal.markDone ? 'MILESTONE_DONE' : 'NOTE',
          note: noteText.trim() || (noteModal.markDone ? `Completed: ${item.next_milestone?.milestone_title || 'Step'}` : 'Follow-up completed'),
          milestone_id: noteModal.markDone ? item.next_milestone?.id : null,
          mark_milestone_done: noteModal.markDone
        },
        { headers: { Authorization: `Bearer ${token}` } }
      );
      setNoteModal({ visible: false, item: null, markDone: false });
      setNoteText('');
      loadHub();
    } catch (e) {
      Alert.alert('Error', e.response?.data?.error || 'Failed to save follow-up.');
    } finally {
      setSavingNote(false);
    }
  };

  const handleWhatsAppReminder = async (item) => {
    const clean = (item.mobile || '').replace(/\D/g, '').slice(-10);
    const daysText = item.days_to_wedding !== null && item.days_to_wedding >= 0
      ? `${item.days_to_wedding} day${item.days_to_wedding === 1 ? '' : 's'} left for your wedding`
      : 'your upcoming wedding';
    const nextStep = item.next_milestone
      ? `\n\nNext scheduled bridal step: *${item.next_milestone.milestone_title}*${item.next_milestone.target_date ? ` (Due: ${item.next_milestone.target_date})` : ''}.`
      : '';
    const msg = `Dear ${item.patient_name},\n\nWarm wishes from Skinssence Laser & Skincare Clinic! With ${daysText}, we want to make sure your bridal skin timeline stays right on track.${nextStep}\n\nPlease reply or call +91 95091 97578 to confirm your next visit with Dr. Ashima Madan.\n\n— Team Skinssence`;
    const url = clean.length === 10
      ? `whatsapp://send?phone=91${clean}&text=${encodeURIComponent(msg)}`
      : `whatsapp://send?text=${encodeURIComponent(msg)}`;
    try {
      await Linking.openURL(url);
      const token = await AsyncStorage.getItem('userToken');
      await axios.post(
        `${API_BASE_URL}/api/bridal/${item.id}/followup`,
        { patient_id: item.patient_id, action_type: 'WHATSAPP', note: 'Sent WhatsApp bridal follow-up reminder' },
        { headers: { Authorization: `Bearer ${token}` } }
      ).catch(() => {});
      loadHub();
    } catch (e) {
      Alert.alert('WhatsApp Error', 'Could not open WhatsApp.');
    }
  };

  const handleCall = (item) => {
    const clean = (item.mobile || '').replace(/\D/g, '').slice(-10);
    if (clean.length < 10) return Alert.alert('Invalid Number', 'No valid mobile number stored.');
    Linking.openURL(`tel:${clean}`);
  };

  const filteredCases = cases.filter(c => {
    if (filterTab === 'ALL_ACTIVE') return c.urgency !== 'COMPLETED';
    return c.urgency === filterTab;
  });

  const getUrgencyBadge = (c) => {
    if (c.urgency === 'COMPLETED') return { bg: '#e2e8f0', text: '#475569', label: '💍 Completed' };
    if (c.days_to_wedding === 0) return { bg: '#dc2626', text: '#fff', label: '🔥 WEDDING TODAY' };
    if (c.urgency === 'URGENT') {
      const dLbl = c.days_to_wedding !== null ? `${c.days_to_wedding}d left` : 'Due Now';
      return { bg: '#fee2e2', text: '#b91c1c', label: `🔴 URGENT • ${dLbl}` };
    }
    if (c.urgency === 'THIS_MONTH') {
      return { bg: '#ffedd5', text: '#c2410c', label: `🟠 ${c.days_to_wedding} Days Left` };
    }
    return {
      bg: '#dcfce7',
      text: '#15803d',
      label: c.days_to_wedding !== null ? `🟢 ${c.days_to_wedding} Days Left` : '🟢 Active'
    };
  };

  return (
    <View style={styles.container}>
      {/* HEADER */}
      <View style={styles.header}>
        <TouchableOpacity onPress={() => navigation.goBack()} style={styles.backBtn}>
          <Ionicons name="arrow-back" size={22} color="#fff" />
        </TouchableOpacity>
        <View style={{ flex: 1 }}>
          <Text style={styles.headerTitle}>💍 Bridal Follow-Up Hub</Text>
          <Text style={styles.headerSub}>Close Tracking Until Marriage Date</Text>
        </View>
        <TouchableOpacity style={styles.enrollTopBtn} onPress={() => setEnrollVisible(true)}>
          <Ionicons name="add-circle" size={16} color="#5C0B0B" style={{ marginRight: 4 }} />
          <Text style={styles.enrollTopBtnText}>Add Bride</Text>
        </TouchableOpacity>
      </View>

      <ScrollView
        contentContainerStyle={{ padding: 14, paddingBottom: 40 }}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => { setRefreshing(true); loadHub(); }} />}
      >
        {/* STATISTICS GRID */}
        <View style={styles.statsGrid}>
          <View style={[styles.statCard, { borderLeftColor: '#5C0B0B' }]}>
            <Text style={styles.statVal}>{stats.total_active || 0}</Text>
            <Text style={styles.statLbl}>Active Brides</Text>
          </View>
          <View style={[styles.statCard, { borderLeftColor: '#dc2626' }]}>
            <Text style={[styles.statVal, { color: '#dc2626' }]}>{stats.urgent_count || 0}</Text>
            <Text style={styles.statLbl}>Urgent / Due</Text>
          </View>
          <View style={[styles.statCard, { borderLeftColor: '#ea580c' }]}>
            <Text style={[styles.statVal, { color: '#ea580c' }]}>{stats.marrying_this_week || 0}</Text>
            <Text style={styles.statLbl}>Wedding ≤ 7d</Text>
          </View>
          <View style={[styles.statCard, { borderLeftColor: '#0369a1' }]}>
            <Text style={[styles.statVal, { color: '#0369a1' }]}>{stats.overdue_milestones || 0}</Text>
            <Text style={styles.statLbl}>Steps Overdue</Text>
          </View>
        </View>

        <View style={styles.revenueBanner}>
          <Text style={styles.revenueText}>
            💼 Active Bridal Plans: <Text style={{ fontWeight: 'bold' }}>₹{Math.round(stats.total_package_value || 0).toLocaleString('en-IN')}</Text>
            {'  •  '}Advance: <Text style={{ fontWeight: 'bold', color: '#15803d' }}>₹{Math.round(stats.total_advance_collected || 0).toLocaleString('en-IN')}</Text>
          </Text>
        </View>

        {/* FILTER TABS */}
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginBottom: 12 }}>
          {[
            { key: 'ALL_ACTIVE', label: `Active (${stats.total_active || 0})` },
            { key: 'URGENT', label: `🔴 Urgent (${stats.urgent_count || 0})` },
            { key: 'THIS_MONTH', label: `🟠 ≤30 Days (${stats.this_month_count || 0})` },
            { key: 'ON_TRACK', label: '🟢 30+ Days' },
            { key: 'COMPLETED', label: `💍 Done (${stats.completed_count || 0})` }
          ].map(t => (
            <TouchableOpacity
              key={t.key}
              style={[styles.tabBtn, filterTab === t.key && styles.tabBtnActive]}
              onPress={() => setFilterTab(t.key)}
            >
              <Text style={[styles.tabText, filterTab === t.key && styles.tabTextActive]}>{t.label}</Text>
            </TouchableOpacity>
          ))}
        </ScrollView>

        {loading ? (
          <ActivityIndicator size="large" color="#5C0B0B" style={{ marginTop: 40 }} />
        ) : filteredCases.length === 0 ? (
          <View style={styles.emptyBox}>
            <Text style={{ fontSize: 32, marginBottom: 8 }}>💍</Text>
            <Text style={styles.emptyTitle}>No Bridal Cases in This Filter</Text>
            <Text style={styles.emptySub}>Tap "+ Add Bride" above to enroll any new or older patient with a wedding date.</Text>
          </View>
        ) : (
          filteredCases.map(c => {
            const badge = getUrgencyBadge(c);
            return (
              <View key={c.id} style={styles.card}>
                <View style={styles.cardTop}>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.brideName}>{c.patient_name}</Text>
                    <Text style={styles.brideSub}>{c.skinssence_id} • 📞 {c.mobile || 'No mobile'}</Text>
                    <Text style={styles.weddingDate}>
                      📅 {c.event_name || 'Wedding'}: <Text style={{ fontWeight: 'bold' }}>{c.target_event_date || 'Date Not Set'}</Text>
                    </Text>
                  </View>
                  <View style={[styles.urgencyBadge, { backgroundColor: badge.bg }]}>
                    <Text style={[styles.urgencyText, { color: badge.text }]}>{badge.label}</Text>
                  </View>
                </View>

                {/* PROGRESS BAR */}
                <View style={styles.progressRow}>
                  <View style={styles.progressBarBg}>
                    <View style={[styles.progressBarFill, { width: `${c.completion_percent || 0}%` }]} />
                  </View>
                  <Text style={styles.progressLabel}>
                    {c.completed_milestones}/{c.total_milestones} steps ({c.completion_percent}%)
                  </Text>
                </View>

                {/* NEXT STEP */}
                {c.next_milestone ? (
                  <View style={[styles.nextStepBox, (c.next_milestone.is_overdue || c.next_milestone.is_due_today) && styles.nextStepOverdue]}>
                    <Text style={styles.nextStepTitle}>
                      {c.next_milestone.is_overdue ? '⚠️ OVERDUE STEP: ' : c.next_milestone.is_due_today ? '⏰ DUE TODAY: ' : '➡️ Next Step: '}
                      {c.next_milestone.milestone_title}
                    </Text>
                    {c.next_milestone.target_date ? (
                      <Text style={styles.nextStepDate}>Target Date: {c.next_milestone.target_date}</Text>
                    ) : null}
                  </View>
                ) : (
                  <Text style={{ fontSize: 12, color: '#15803d', fontWeight: '600', marginTop: 6 }}>✓ All planned steps completed!</Text>
                )}

                {/* LAST FOLLOWUP */}
                {c.last_followup ? (
                  <Text style={styles.lastFollowupText}>
                    📝 Last follow-up ({c.last_followup.staff_name}): "{c.last_followup.note}"
                  </Text>
                ) : null}

                {/* ACTION BUTTONS */}
                <View style={styles.actionsRow}>
                  {c.next_milestone && (
                    <TouchableOpacity
                      style={[styles.actionBtn, { backgroundColor: '#dcfce7', borderColor: '#86efac' }]}
                      onPress={() => {
                        setNoteText(`Completed ${c.next_milestone.milestone_title}`);
                        setNoteModal({ visible: true, item: c, markDone: true });
                      }}
                    >
                      <Text style={[styles.actionText, { color: '#15803d' }]}>✅ Step Done</Text>
                    </TouchableOpacity>
                  )}

                  <TouchableOpacity
                    style={[styles.actionBtn, { backgroundColor: '#dcfce7', borderColor: '#22c55e' }]}
                    onPress={() => handleWhatsAppReminder(c)}
                  >
                    <Text style={[styles.actionText, { color: '#166534' }]}>💬 WhatsApp</Text>
                  </TouchableOpacity>

                  <TouchableOpacity
                    style={[styles.actionBtn, { backgroundColor: '#e0f2fe', borderColor: '#7dd3fc' }]}
                    onPress={() => handleCall(c)}
                  >
                    <Text style={[styles.actionText, { color: '#0369a1' }]}>📞 Call</Text>
                  </TouchableOpacity>

                  <TouchableOpacity
                    style={[styles.actionBtn, { backgroundColor: '#fef3c7', borderColor: '#fcd34d' }]}
                    onPress={() => {
                      setNoteText('');
                      setNoteModal({ visible: true, item: c, markDone: false });
                    }}
                  >
                    <Text style={[styles.actionText, { color: '#b45309' }]}>📝 Note</Text>
                  </TouchableOpacity>

                  <TouchableOpacity
                    style={[styles.actionBtn, { backgroundColor: '#f1f5f9', borderColor: '#cbd5e1' }]}
                    onPress={() => navigation.navigate('PatientProfile', { patientId: c.patient_id })}
                  >
                    <Text style={[styles.actionText, { color: '#334155' }]}>👤 Profile</Text>
                  </TouchableOpacity>
                </View>
              </View>
            );
          })
        )}
      </ScrollView>

      {/* ENROLL EXISTING/OLDER PATIENT MODAL */}
      <Modal visible={enrollVisible} transparent animationType="slide" onRequestClose={() => setEnrollVisible(false)}>
        <View style={styles.modalOverlay}>
          <View style={styles.modalBox}>
            <Text style={styles.modalTitle}>💍 Enroll Patient in Bridal Hub</Text>
            <Text style={styles.modalSub}>Works for new or older registered patients whose wedding date is decided later.</Text>

            {selectedPatient ? (
              <View style={styles.selectedPatBox}>
                <Text style={{ fontWeight: 'bold', color: '#5C0B0B' }}>
                  {selectedPatient.first_name} {selectedPatient.last_name || ''} ({selectedPatient.skinssence_id})
                </Text>
                <TouchableOpacity onPress={() => setSelectedPatient(null)}>
                  <Text style={{ color: '#dc2626', fontWeight: '600', fontSize: 12 }}>Change</Text>
                </TouchableOpacity>
              </View>
            ) : (
              <>
                <TextInput
                  style={styles.input}
                  placeholder="Search patient by name, mobile, or S-ID..."
                  value={patientQuery}
                  onChangeText={handleSearchPatients}
                />
                {searching && <ActivityIndicator size="small" color="#5C0B0B" />}
                {searchResults.length > 0 && (
                  <ScrollView style={{ maxHeight: 140, borderWidth: 1, borderColor: '#e2e8f0', borderRadius: 8, marginBottom: 10 }}>
                    {searchResults.map(p => (
                      <TouchableOpacity
                        key={p.id}
                        style={styles.searchItem}
                        onPress={() => { setSelectedPatient(p); setSearchResults([]); }}
                      >
                        <Text style={{ fontWeight: '600', color: '#1e293b' }}>{p.first_name} {p.last_name || ''} ({p.skinssence_id})</Text>
                        <Text style={{ fontSize: 12, color: '#64748b' }}>📞 {p.mobile}</Text>
                      </TouchableOpacity>
                    ))}
                  </ScrollView>
                )}
              </>
            )}

            <Text style={styles.label}>Wedding / Marriage Date</Text>
            <TouchableOpacity style={styles.dateBtn} onPress={() => setShowDatePicker(true)}>
              <Text style={{ fontWeight: 'bold', color: '#1e293b' }}>📅 {weddingDate.toISOString().slice(0, 10)}</Text>
            </TouchableOpacity>
            {showDatePicker && (
              <DateTimePicker
                value={weddingDate}
                mode="date"
                display={Platform.OS === 'ios' ? 'spinner' : 'default'}
                onChange={(e, d) => {
                  setShowDatePicker(false);
                  if (d) setWeddingDate(d);
                }}
              />
            )}

            <Text style={styles.label}>Protocol / Plan Title</Text>
            <TextInput style={styles.input} value={planTitle} onChangeText={setPlanTitle} />

            <View style={{ flexDirection: 'row', gap: 10 }}>
              <View style={{ flex: 1 }}>
                <Text style={styles.label}>Package Price (₹)</Text>
                <TextInput style={styles.input} keyboardType="numeric" placeholder="0" value={packagePrice} onChangeText={setPackagePrice} />
              </View>
              <View style={{ flex: 1 }}>
                <Text style={styles.label}>Advance Paid (₹)</Text>
                <TextInput style={styles.input} keyboardType="numeric" placeholder="0" value={advancePaid} onChangeText={setAdvancePaid} />
              </View>
            </View>

            <View style={styles.modalActions}>
              <TouchableOpacity style={styles.cancelBtn} onPress={() => setEnrollVisible(false)}>
                <Text style={{ color: '#475569', fontWeight: 'bold' }}>Cancel</Text>
              </TouchableOpacity>
              <TouchableOpacity style={styles.saveBtn} onPress={handleEnrollSubmit} disabled={enrolling}>
                {enrolling ? <ActivityIndicator size="small" color="#fff" /> : <Text style={{ color: '#fff', fontWeight: 'bold' }}>Enroll Bride</Text>}
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>

      {/* FOLLOW-UP NOTE / STEP DONE MODAL */}
      <Modal visible={noteModal.visible} transparent animationType="fade" onRequestClose={() => setNoteModal({ visible: false, item: null, markDone: false })}>
        <View style={styles.modalOverlay}>
          <View style={styles.modalBox}>
            <Text style={styles.modalTitle}>
              {noteModal.markDone ? '✅ Complete Step & Log Note' : '📝 Log Bridal Follow-Up Note'}
            </Text>
            <Text style={styles.modalSub}>{noteModal.item?.patient_name}</Text>
            <TextInput
              style={[styles.input, { height: 80, textAlignVertical: 'top' }]}
              multiline
              placeholder="Enter call outcome, appointment date confirmed, or remarks..."
              value={noteText}
              onChangeText={setNoteText}
            />
            <View style={styles.modalActions}>
              <TouchableOpacity style={styles.cancelBtn} onPress={() => setNoteModal({ visible: false, item: null, markDone: false })}>
                <Text style={{ color: '#475569', fontWeight: 'bold' }}>Cancel</Text>
              </TouchableOpacity>
              <TouchableOpacity style={styles.saveBtn} onPress={handleSaveFollowup} disabled={savingNote}>
                {savingNote ? <ActivityIndicator size="small" color="#fff" /> : <Text style={{ color: '#fff', fontWeight: 'bold' }}>Save</Text>}
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#f8fafc' },
  header: { backgroundColor: '#5C0B0B', paddingTop: 46, paddingBottom: 14, paddingHorizontal: 14, flexDirection: 'row', alignItems: 'center' },
  backBtn: { marginRight: 10, padding: 4 },
  headerTitle: { color: '#fff', fontSize: 18, fontWeight: 'bold' },
  headerSub: { color: '#fde68a', fontSize: 11 },
  enrollTopBtn: { backgroundColor: '#fef3c7', paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8, flexDirection: 'row', alignItems: 'center' },
  enrollTopBtnText: { color: '#5C0B0B', fontWeight: 'bold', fontSize: 12 },
  statsGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 10 },
  statCard: { flex: 1, minWidth: '46%', backgroundColor: '#fff', padding: 12, borderRadius: 10, borderLeftWidth: 4, elevation: 1 },
  statVal: { fontSize: 22, fontWeight: 'bold', color: '#1e293b' },
  statLbl: { fontSize: 11, color: '#64748b', marginTop: 2 },
  revenueBanner: { backgroundColor: '#fff', padding: 10, borderRadius: 8, marginBottom: 12, borderWidth: 1, borderColor: '#e2e8f0' },
  revenueText: { fontSize: 12, color: '#334155', textAlign: 'center' },
  tabBtn: { backgroundColor: '#fff', paddingHorizontal: 12, paddingVertical: 7, borderRadius: 20, marginRight: 8, borderWidth: 1, borderColor: '#cbd5e1' },
  tabBtnActive: { backgroundColor: '#5C0B0B', borderColor: '#5C0B0B' },
  tabText: { fontSize: 12, fontWeight: '600', color: '#475569' },
  tabTextActive: { color: '#fff' },
  emptyBox: { backgroundColor: '#fff', padding: 30, borderRadius: 12, alignItems: 'center', marginTop: 20 },
  emptyTitle: { fontSize: 16, fontWeight: 'bold', color: '#1e293b' },
  emptySub: { fontSize: 12, color: '#64748b', textAlign: 'center', marginTop: 4 },
  card: { backgroundColor: '#fff', borderRadius: 12, padding: 14, marginBottom: 12, elevation: 2, borderWidth: 1, borderColor: '#e2e8f0' },
  cardTop: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start' },
  brideName: { fontSize: 16, fontWeight: 'bold', color: '#1e293b' },
  brideSub: { fontSize: 12, color: '#64748b', marginTop: 2 },
  weddingDate: { fontSize: 12, color: '#5C0B0B', marginTop: 4 },
  urgencyBadge: { paddingHorizontal: 8, paddingVertical: 4, borderRadius: 6 },
  urgencyText: { fontSize: 11, fontWeight: 'bold' },
  progressRow: { flexDirection: 'row', alignItems: 'center', marginTop: 10, gap: 8 },
  progressBarBg: { flex: 1, height: 8, backgroundColor: '#e2e8f0', borderRadius: 4, overflow: 'hidden' },
  progressBarFill: { height: '100%', backgroundColor: '#16a34a' },
  progressLabel: { fontSize: 11, fontWeight: '600', color: '#475569' },
  nextStepBox: { backgroundColor: '#f8fafc', padding: 8, borderRadius: 8, marginTop: 8, borderWidth: 1, borderColor: '#e2e8f0' },
  nextStepOverdue: { backgroundColor: '#fef2f2', borderColor: '#fca5a5' },
  nextStepTitle: { fontSize: 12, fontWeight: 'bold', color: '#1e293b' },
  nextStepDate: { fontSize: 11, color: '#64748b', marginTop: 2 },
  lastFollowupText: { fontSize: 11, color: '#475569', fontStyle: 'italic', marginTop: 6 },
  actionsRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 10 },
  actionBtn: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: 6, borderWidth: 1 },
  actionText: { fontSize: 11, fontWeight: 'bold' },
  modalOverlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.5)', justifyContent: 'center', padding: 18 },
  modalBox: { backgroundColor: '#fff', borderRadius: 12, padding: 16 },
  modalTitle: { fontSize: 17, fontWeight: 'bold', color: '#5C0B0B' },
  modalSub: { fontSize: 12, color: '#64748b', marginBottom: 10 },
  label: { fontSize: 12, fontWeight: '600', color: '#334155', marginBottom: 4 },
  input: { borderWidth: 1, borderColor: '#cbd5e1', borderRadius: 8, padding: 10, fontSize: 13, marginBottom: 10, backgroundColor: '#fff' },
  dateBtn: { borderWidth: 1, borderColor: '#cbd5e1', borderRadius: 8, padding: 10, marginBottom: 10, backgroundColor: '#f8fafc' },
  selectedPatBox: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', backgroundColor: '#fef2f2', padding: 10, borderRadius: 8, marginBottom: 10, borderWidth: 1, borderColor: '#fca5a5' },
  searchItem: { padding: 10, borderBottomWidth: 1, borderBottomColor: '#f1f5f9' },
  modalActions: { flexDirection: 'row', justifyContent: 'flex-end', gap: 10, marginTop: 8 },
  cancelBtn: { paddingHorizontal: 16, paddingVertical: 10, borderRadius: 8, backgroundColor: '#f1f5f9' },
  saveBtn: { paddingHorizontal: 18, paddingVertical: 10, borderRadius: 8, backgroundColor: '#5C0B0B' }
});
