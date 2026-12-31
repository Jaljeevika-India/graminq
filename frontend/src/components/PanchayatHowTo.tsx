import { Link } from 'react-router-dom';
import { useAuth } from '../lib/auth';

/** What to do when no gram panchayat boundaries are loaded: said the same way wherever the gap shows. */
export default function PanchayatHowTo() {
  const { can } = useAuth();
  return can('admin')
    ? <>Add them in <Link to="/upload">Data Upload</Link> (Administrative boundaries, level “Panchayat”), then press <b>Recompute now</b> so each water body gets its panchayat.</>
    : <>Ask an administrator to add them (Data Upload, Administrative boundaries, level “Panchayat”).</>;
}
