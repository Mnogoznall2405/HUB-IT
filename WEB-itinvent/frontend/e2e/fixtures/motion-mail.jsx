import React,{useState} from 'react';
import {createRoot} from 'react-dom/client';
import {ThemeProvider,createTheme} from '@mui/material/styles';
import MailFolderRail from '../../src/components/mail/MailFolderRail';
import MailMessageList from '../../src/components/mail/MailMessageList';
import useMailKeyboardShortcuts from '../../src/components/mail/useMailKeyboardShortcuts';
import useMailAdjacentMessageSelection from '../../src/components/mail/useMailAdjacentMessageSelection';

const items = [
 {id:'first',sender_display:'Снабжение',subject:'Поставка мониторов',body_preview:'Поставка запланирована на пятницу'},
 {id:'second',sender_display:'Отдел ИТ',subject:'Подготовка рабочих мест',body_preview:'Согласован список оборудования'},
 {id:'third',sender_display:'Служба поддержки',subject:'Обновление сети',body_preview:'Работы начнутся после 19 часов'},
].map(item => ({...item,sender_email:'demo@example.org',sender:'demo@example.org',is_read:item.id !== 'third',received_at:'2026-01-03T08:00:00Z'}));
if (window.location.search === '?large') {
 for (let i = 4; i <= 401; i += 1) items.push({ ...items[0], id: String(i), subject: 'Поставка ' + i });
}
const folders=[{id:'inbox',label:'Входящие',well_known_key:'inbox',icon_key:'inbox'},{id:'sent',label:'Отправленные',well_known_key:'sent',icon_key:'sent'}];
const noop=()=>{};
function Example(){
 const [folder,choose]=useState('inbox');
 const [id,select]=useState('');
 const [messages, setMessages] = useState(items);
 const selectedIdRef = React.useRef('');
 const selectAdjacentMessage = useMailAdjacentMessageSelection({
   listData: { items: messages }, selectedId: id, selectedIdRef, setSelectedId: select,
   setSelectedByMode: noop, setSelectedConversation: noop, setSelectedMessage: noop, viewMode: 'messages', folder,
 });
 useMailKeyboardShortcuts({ selectAdjacentMessage });
 const mark = row => setMessages(list => list.map(item => item.id === row.id ? {...item, is_read: !item.is_read} : item));
 const [checked, setChecked] = useState([]);
 const toggle = key => setChecked(prev => prev.includes(key) ? prev.filter(value => value !== key) : [...prev, key]);
 return <ThemeProvider theme={createTheme({palette:{mode:"dark"}})}><div style={{display:'grid',gridTemplateColumns:'252px 460px',background:'#191d23',color:'#f5f7fa',height:700}}>
 <MailFolderRail folder={folder} folderTreeItems={folders} onFolderChange={choose} viewMode="messages"/>
 <MailMessageList folder={folder} listData={{items:messages,has_more:false}} selectedId={id} onSelectId={select} selectedItems={checked} onToggleSelectedListItem={toggle} formatTime={()=>'10:17'} getAvatarColor={()=>'#1170aa'} getInitials={()=>'П'} viewMode="messages" isMobile={false} onSwipeRead={mark} onSwipeDelete={noop} onArchiveMessage={noop} messageListRef={{current:null}} loadMoreSentinelRef={{current:null}} />
 </div></ThemeProvider>
}
createRoot(document.getElementById('root')).render(<Example/>);
